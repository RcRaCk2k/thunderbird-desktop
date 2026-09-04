/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

use std::{cell::Cell, cmp, fmt::Debug, ops::ControlFlow, sync::Arc, time::Duration};

use http::{Method, Request};
use moz_http::{Response, StatusCode};
use ms_graph_tb::{
    Operation,
    batching::{BatchRequest, BatchResponse},
};
use operation_queue::{OperationQueue, QueuedOperation};
use protocol_shared::{
    ServerType,
    client::ProtocolClient,
    error::ProtocolError,
    operation_sender::{OperationRequestOptions, OperationSender, ResponseProcessor},
};
use url::Url;
use uuid::Uuid;
use xpcom::RefPtr;

use crate::error::XpComGraphError;

mod change_flag_status;
mod change_read_status;
mod change_read_status_all;
mod check_connectivity;
mod copy_folder;
mod copy_message;
mod create_folder;
mod create_message;
mod delete_folder;
mod delete_message;
mod detect_calendars;
mod empty_folder;
mod get_message;
mod mark_as_junk;
mod move_folder;
mod move_message;
mod send_message;
mod sync_calendar_items;
mod sync_folder_hierarchy;
mod sync_messages_for_folder;
mod update_folder;

// Graph only supports a single maximum batch size.
// See <https://learn.microsoft.com/en-us/graph/json-batching>
const GRAPH_MAXIMUM_BATCH_SIZE: usize = 20;

/// The minimum amont of time to wait before retrying a request that's being
/// throttled/rate-limited. Set to 30s.
const MIN_BACKOFF: Duration = Duration::from_secs(30);

/// The maximum amount of time to wait before retrying a rate-limited request
/// (fallback only, when the server sends no `Retry-After`). Kept short: an
/// interactive operation such as sending a message should surface an error
/// rather than silently retry for many minutes.
const MAX_BACKOFF: Duration = Duration::from_secs(300);

/// The factor by which to multiply the amount of time to wait between retries
/// for a request that's being throttled/rate-limited.
const EXP_BACKOFF_FACTOR: u32 = 2;

/// How many times a rate-limited (429) request is retried before the 429 is
/// surfaced to the caller as an error instead of retrying again.
const MAX_RATE_LIMIT_RETRIES: u32 = 5;

/// Upper bound applied to a server-provided `Retry-After` value, so a bogus or
/// hostile header can't park a request for a very long time.
const MAX_RETRY_AFTER: Duration = Duration::from_secs(300);

/// A [`ResponseProcessor`] that decides how long to wait before retrying a
/// request that is being rate-limited (HTTP 429).
///
/// When Graph includes a `Retry-After` header we honour it (clamped to
/// [`MAX_RETRY_AFTER`]); otherwise we fall back to [exponential backoff]
/// starting at [`MIN_BACKOFF`], capped at [`MAX_BACKOFF`], multiplied by
/// [`EXP_BACKOFF_FACTOR`] each time. After [`MAX_RATE_LIMIT_RETRIES`] attempts
/// the 429 is surfaced to the caller as an error instead of retrying forever.
///
/// [exponential backoff]: https://en.wikipedia.org/wiki/Exponential_backoff
struct GraphResponseProcessor {
    next_backoff: Duration,
    rate_limit_retries: u32,
}

impl GraphResponseProcessor {
    pub(crate) fn new() -> GraphResponseProcessor {
        GraphResponseProcessor {
            next_backoff: MIN_BACKOFF,
            rate_limit_retries: 0,
        }
    }

    /// Calculates the amount of time to wait before performing the next retry.
    ///
    /// This function also ensures the delay doesn't exceed [`MAX_BACKOFF`], and
    /// updates the current [`GraphResponseProcessor`] so the next backoff delay
    /// (if necessary) is correctly calculated.
    fn backoff_delay(&mut self) -> Duration {
        let backoff_delay = self.next_backoff;

        let next_backoff = backoff_delay.saturating_mul(EXP_BACKOFF_FACTOR);
        let next_backoff = cmp::min(next_backoff, MAX_BACKOFF);
        self.next_backoff = next_backoff;

        backoff_delay
    }
}

impl ResponseProcessor for GraphResponseProcessor {
    type ReturnValue = Response;
    type Error = XpComGraphError;

    fn handles_error_status(&self, status: StatusCode) -> bool {
        // The only error for which we have any specific logic is rate-limiting.
        status.0 == 429
    }

    async fn check_response_for_error(
        &mut self,
        name: &str,
        resp: Response,
    ) -> Result<ControlFlow<Self::ReturnValue, Duration>, Self::Error> {
        let code = resp.status()?;

        // If we're getting rate-limited, wait and retry: honour the server's
        // `Retry-After` hint when it sends one, otherwise use exponential
        // backoff. After `MAX_RATE_LIMIT_RETRIES` we stop and let the 429
        // surface as an error, so an interactive operation doesn't hang
        // indefinitely.
        if let StatusCode(429) = code {
            self.rate_limit_retries += 1;
            if self.rate_limit_retries <= MAX_RATE_LIMIT_RETRIES {
                let delay = retry_after_delay(&resp).unwrap_or_else(|| self.backoff_delay());
                log::warn!(
                    "Rate-limit hit ({}/{MAX_RATE_LIMIT_RETRIES}); waiting {}s before retry: {name}",
                    self.rate_limit_retries,
                    delay.as_secs(),
                );
                return Ok(ControlFlow::Continue(delay));
            }
            log::error!(
                "Still rate-limited after {MAX_RATE_LIMIT_RETRIES} retries, giving up: {name}"
            );
        } else {
            log::debug!("Request is not being rate-limited: {name}");
        }

        // Not rate-limited (or out of retries): pass a success response
        // through, turn any error status into an error.
        resp.error_from_status()
            .map(ControlFlow::Break)
            .map_err(Into::into)
    }
}

/// Parse a `Retry-After` response header into a wait [`Duration`].
///
/// Microsoft Graph sends `Retry-After` as an integer number of seconds. A
/// missing header, an HTTP-date form, or an unparseable value all yield `None`
/// (the caller then falls back to exponential backoff). The result is clamped
/// to `[1s, MAX_RETRY_AFTER]`.
fn retry_after_delay(resp: &Response) -> Option<Duration> {
    let values = resp.header("Retry-After").ok()?;
    let seconds: u64 = values.first()?.trim().parse().ok()?;
    Some(Duration::from_secs(
        seconds.clamp(1, MAX_RETRY_AFTER.as_secs()),
    ))
}

/// The result from a Graph operation, containing either the HTTP response or an
/// error.
type GraphOperationResult = Result<Response, XpComGraphError>;

/// The Graph implementation of the [`QueuedOperation`] trait. It wraps around a
/// [`Request`].
pub(crate) struct QueuedGraphOperation<ServerT: ServerType + 'static> {
    operation_id: Uuid,
    request: Request<Vec<u8>>,
    sender: Cell<Option<oneshot::Sender<GraphOperationResult>>>,
    options: OperationRequestOptions,
    op_sender: Arc<OperationSender<ServerT>>,
}

impl<ServerT> QueuedGraphOperation<ServerT>
where
    ServerT: ServerType + 'static,
{
    /// Create a new [`QueuedGraphOperation`] and return it, along a channel
    /// [`Receiver`] that will be used to communicate the operation's result to
    /// the consumer.
    ///
    /// [`Receiver`]: oneshot::Receiver
    pub(crate) fn new(
        request: Request<Vec<u8>>,
        options: OperationRequestOptions,
        op_sender: Arc<OperationSender<ServerT>>,
    ) -> (Self, oneshot::Receiver<GraphOperationResult>) {
        let (snd, rcv) = oneshot::channel();

        let operation_id = Uuid::new_v4();
        let op = QueuedGraphOperation {
            operation_id,
            request,
            sender: Cell::new(Some(snd)),
            options,
            op_sender,
        };

        (op, rcv)
    }

    /// The unique ID associated with this operation.
    ///
    /// In general, this is useful for tracing an operation through application phases.
    pub(crate) fn id(&self) -> &Uuid {
        &self.operation_id
    }

    /// The name for this operation.
    ///
    /// Generated by concatenating the request's method and URI, e.g. "GET /me".
    pub(crate) fn name(&self) -> String {
        format!("{} {}", self.request.method(), self.request.uri())
    }

    /// Communicates the given [`QueuedGraphOperation`] to the listener through
    /// the channel that was created by [`QueuedGraphOperation::new`].
    fn send_result(&self, res: GraphOperationResult) {
        match self.sender.take() {
            Some(sender) => {
                if let Err(err) = sender.send(res) {
                    log::error!("error communicating the result of a queued request: {err}");
                }
            }
            None => log::error!(
                "trying to send result for operation {} on already used oneshot channel",
                self.name()
            ),
        }
    }
}

impl<ServerT> QueuedOperation for QueuedGraphOperation<ServerT>
where
    ServerT: ServerType + 'static,
{
    async fn perform(&self) {
        let resp_processor = GraphResponseProcessor::new();

        let res = self
            .op_sender
            .send_request(
                &self.operation_id,
                &self.name(),
                &self.request,
                &self.options,
                resp_processor,
            )
            .await;

        self.send_result(res);
    }
}

// `Cell` only implements `Debug` if the inner type also implements `Copy`
// (which isn't the case here), so we need a custom implementation that leaves
// it out of the debug output.
impl<ServerT> Debug for QueuedGraphOperation<ServerT>
where
    ServerT: ServerType + 'static,
{
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("QueuedEwsOperation")
            .field("operation_id", &self.operation_id)
            .field("request", &self.request)
            .field("options", &self.options)
            .finish()
    }
}

pub(crate) struct XpComGraphClient<ServerT: ServerType + 'static> {
    queue: OperationQueue,
    op_sender: Arc<OperationSender<ServerT>>,
}

impl<ServerT: ServerType> XpComGraphClient<ServerT> {
    pub(crate) fn new(
        server: RefPtr<ServerT>,
        base_url: Url,
    ) -> Result<XpComGraphClient<ServerT>, XpComGraphError> {
        let op_sender = OperationSender::new(base_url.clone(), server)?;
        let op_sender = Arc::new(op_sender);

        // Start the queue with a few runners. Microsoft 365 throttles a mailbox
        // hard past ~4 concurrent requests (HTTP 429), and this number is
        // per-account, so keep it at 4. In the future we could move
        // `maximumConnectionsNumber` from `nsIImapIncomingServer` to
        // `nsIMsgIncomingServer` and use its value here.
        let queue =
            OperationQueue::new(|fut| moz_task::spawn_local("graph_operation_queue", fut).detach());
        queue.start(4).map_err(ProtocolError::from)?;

        Ok(XpComGraphClient { queue, op_sender })
    }

    /// Checks whether the client is still running (i.e. at least one of the
    /// operation queue's runners is still active).
    pub(crate) fn running(&self) -> bool {
        self.queue.running()
    }

    /// Checks whether the client is fully idle, i.e. it's not doing anything
    /// besides waiting for new operations to be triggered.
    pub(crate) fn idle(&self) -> bool {
        self.queue.idle()
    }

    /// Return the [`Url`] that serves as the Graph API base for this account,
    /// i.e. the mailbox root every generated path is appended to.
    ///
    /// This is the value of the account's `graph_base_url` property if set,
    /// otherwise its generic endpoint (`ews_url`). It is either the signed-in
    /// user's mailbox (`.../v1.0/me`) or, for a Microsoft 365 shared mailbox,
    /// `.../v1.0/users/{smtp-address}`. See [`normalize_graph_base_url`] for the
    /// backwards-compatibility handling of bare endpoints such as
    /// `https://graph.microsoft.com/`.
    ///
    /// Note that the final value for this URL must be computed at the time of
    /// access since internally, the operation sender has observers that can
    /// change the configured URLs at runtime.
    pub(crate) fn base_api_url(&self) -> Result<Url, XpComGraphError> {
        let configured = self
            .op_sender
            .graph_base_url()
            .unwrap_or_else(|| self.op_sender.base_url());

        Ok(normalize_graph_base_url(configured))
    }

    /// Return the [`Url`] that serves as the Graph API `$batch` endpoint.
    ///
    /// Unlike per-item requests, `$batch` is not scoped to a mailbox: it always
    /// lives directly under the API version (`.../v1.0/$batch`), and the
    /// per-item URLs inside the batch body carry the mailbox path instead.
    pub(crate) fn base_batch_api_url(&self) -> Result<Url, XpComGraphError> {
        let mut batch_api_url = api_version_root(self.base_api_url()?);

        {
            let mut batch_api_path = batch_api_url
                .path_segments_mut()
                .or(Err(nserror::NS_ERROR_MALFORMED_URI))?;
            batch_api_path.push("$batch");
        }

        Ok(batch_api_url)
    }

    async fn send_request<Op>(
        &self,
        operation: Op,
        options: OperationRequestOptions,
    ) -> Result<Response, XpComGraphError>
    where
        Op: Operation,
    {
        let request = operation.build_request()?;
        self.send_raw_request_with_queue(request, options).await
    }

    async fn send_batch_request_json_response<Op>(
        &self,
        operations: Vec<Op>,
        options: OperationRequestOptions,
    ) -> Result<Vec<Op::Response>, XpComGraphError>
    where
        Op: Operation,
        Op::Response: Default,
    {
        let mut results: Vec<Op::Response> = Vec::new();

        // Consume the vector into a vector of blocks with the correct blocksize.
        let mut iter = operations.into_iter();
        let blocks: Vec<Vec<_>> = std::iter::from_fn(|| {
            let block: Vec<_> = iter.by_ref().take(GRAPH_MAXIMUM_BATCH_SIZE).collect();
            if block.is_empty() { None } else { Some(block) }
        })
        .collect();

        // Send each block.
        for block in blocks {
            let batch_request = BatchRequest::new(block);

            let resource_url = self.base_batch_api_url()?;

            let body = serde_json::to_vec(&batch_request).map_err(XpComGraphError::Json)?;

            let request = Request::builder()
                .method(Method::POST)
                .uri(resource_url.as_str())
                .header("Content-Type", "application/json")
                .body(body)
                .map_err(ProtocolError::from)?;

            let batch_response = self.send_raw_request_with_queue(request, options).await?;

            let batch_response: BatchResponse<Op::Response> =
                BatchResponse::new_from_json_slice(batch_response.body())
                    .map_err(XpComGraphError::Json)?;

            let responses = batch_response
                .responses
                .into_iter()
                .filter(|response| response.status.is_success())
                .map(|response| response.body);

            results.extend(responses);
        }

        Ok(results)
    }

    async fn send_request_json_response<Op>(
        &self,
        operation: Op,
        options: OperationRequestOptions,
    ) -> Result<Op::Response, XpComGraphError>
    where
        Op: Operation,
    {
        let response = self.send_request(operation, options).await?;
        let mut response_body = response.body();
        if response_body.is_empty() {
            // If the endpoint returns an empty (0 bytes) response, we'll
            // hit a parse error because `serde_json` doesn't know how to
            // handle empty byte slices. In this case, we give it something
            // that parses as the unit type (`()`), since that's the only
            // case in which an empty body would be a valid response.
            response_body = "null".as_bytes();
        }

        let value: Op::Response =
            serde_json::from_slice(response_body).map_err(XpComGraphError::Json)?;
        Ok(value)
    }

    async fn send_raw_request_with_queue(
        &self,
        request: Request<Vec<u8>>,
        options: OperationRequestOptions,
    ) -> Result<Response, XpComGraphError> {
        let (queued_op, rcv) = QueuedGraphOperation::new(request, options, self.op_sender.clone());

        let operation_id = *queued_op.id();
        let operation_name = queued_op.name();

        log::info!("Enqueueing operation {operation_id}: type = {operation_name}",);

        self.queue
            .enqueue(Box::new(queued_op))
            .await
            .map_err(ProtocolError::from)?;
        let result = rcv.await;

        log::info!("Queued operation {operation_id} completed: type = {operation_name}",);

        result.map_err(ProtocolError::from)?
    }
}

/// Normalise a configured Graph base URL into the mailbox root that the
/// generated `ms_graph_tb` path code appends to.
///
/// The generated code is built from the Graph 1.0 OpenAPI spec with the `/me`
/// prefix stripped, so it expects to be handed a URL that already points at a
/// concrete mailbox, e.g. `https://graph.microsoft.com/v1.0/me` or
/// `https://graph.microsoft.com/v1.0/users/shared@example.com`.
///
/// For backwards compatibility, a *bare* endpoint whose path is empty or `/`
/// (this is what existing Graph accounts store in `ews_url`, namely
/// `https://graph.microsoft.com/`, and what the test fake server uses) is
/// rewritten to target the signed-in user's mailbox at the expected API
/// version, i.e. `<origin>/v1.0/me`.
///
/// Any other value is used verbatim (minus a trailing slash), so an operator
/// can point an account at an arbitrary mailbox or even a different API
/// version.
fn normalize_graph_base_url(mut url: Url) -> Url {
    if matches!(url.path(), "" | "/") {
        url.set_path("/v1.0/me");
    } else {
        let trimmed = url.path().trim_end_matches('/').to_owned();
        url.set_path(&trimmed);
    }

    url
}

/// Given a normalised Graph base URL (see [`normalize_graph_base_url`]), return
/// the URL of the API-version root, i.e. everything up to and including the
/// `v1.0` segment, dropping the mailbox (`me` / `users/{id}`) part.
///
/// This is where the non-mailbox-scoped `$batch` endpoint lives.
fn api_version_root(mut url: Url) -> Url {
    let mut kept: Vec<String> = url
        .path_segments()
        .into_iter()
        .flatten()
        .take_while(|segment| *segment != "me" && *segment != "users")
        .map(String::from)
        .collect();

    // Defend against unusual configurations that omit the API version: the
    // generated code and `$batch` handling both assume `v1.0`.
    if !kept.iter().any(|segment| segment == "v1.0") {
        kept.push(String::from("v1.0"));
    }

    url.set_path(&format!("/{}", kept.join("/")));

    url
}

#[cfg(test)]
mod base_url_tests {
    use super::{api_version_root, normalize_graph_base_url};
    use url::Url;

    fn norm(input: &str) -> String {
        normalize_graph_base_url(Url::parse(input).unwrap()).to_string()
    }

    fn batch_root(input: &str) -> String {
        let normalized = normalize_graph_base_url(Url::parse(input).unwrap());
        let mut root = api_version_root(normalized);
        root.path_segments_mut().unwrap().push("$batch");
        root.to_string()
    }

    #[test]
    fn bare_graph_endpoint_is_upgraded_to_me() {
        // Existing accounts store this in `ews_url`.
        assert_eq!(
            norm("https://graph.microsoft.com/"),
            "https://graph.microsoft.com/v1.0/me"
        );
        assert_eq!(
            norm("https://graph.microsoft.com"),
            "https://graph.microsoft.com/v1.0/me"
        );
        // The fake server used in the xpcshell tests.
        assert_eq!(
            norm("http://127.0.0.1:1234/"),
            "http://127.0.0.1:1234/v1.0/me"
        );
    }

    #[test]
    fn explicit_me_endpoint_is_preserved() {
        assert_eq!(
            norm("https://graph.microsoft.com/v1.0/me/"),
            "https://graph.microsoft.com/v1.0/me"
        );
    }

    #[test]
    fn shared_mailbox_endpoint_is_preserved() {
        assert_eq!(
            norm("https://graph.microsoft.com/v1.0/users/shared@example.com/"),
            "https://graph.microsoft.com/v1.0/users/shared@example.com"
        );
    }

    #[test]
    fn batch_endpoint_is_never_mailbox_scoped() {
        assert_eq!(
            batch_root("https://graph.microsoft.com/"),
            "https://graph.microsoft.com/v1.0/$batch"
        );
        assert_eq!(
            batch_root("https://graph.microsoft.com/v1.0/me"),
            "https://graph.microsoft.com/v1.0/$batch"
        );
        assert_eq!(
            batch_root("https://graph.microsoft.com/v1.0/users/shared@example.com/"),
            "https://graph.microsoft.com/v1.0/$batch"
        );
    }
}

impl<ServerT: ServerType> ProtocolClient for XpComGraphClient<ServerT> {
    async fn shutdown(self: Arc<XpComGraphClient<ServerT>>) {
        // Tell the queue to stop its workers.
        self.queue.stop().await;

        // Send the shutdown signal to the operation sender so it can start
        // cleaning up.
        self.op_sender.shutdown().await;
    }
}

/// Provides the `required` method for `Option<T>` and `Option<Nullable<T>>`.
trait Required<T> {
    /// Unwrap the value, whether nullable or not, returning an
    /// [`XpComGraphError::Processing`] error if the value is not present or
    /// null.
    ///
    /// The `err` message should typically be the field expected to be present.
    ///
    /// Nullable types will often require an annotation to disambiguate which
    /// implementation should be used, if the type checker can't figure it out
    /// from context. E.g., `let id: String = foo.id.required("foo id")?;`.
    fn required(self, err: &str) -> Result<T, XpComGraphError>;
}

impl<T> Required<T> for Option<T> {
    fn required(self, err: &str) -> Result<T, XpComGraphError> {
        self.ok_or_else(|| XpComGraphError::Processing {
            message: format!("expected field missing: {err}"),
        })
    }
}

impl<T> Required<T> for Option<Option<T>> {
    fn required(self, err: &str) -> Result<T, XpComGraphError> {
        self.flatten().ok_or_else(|| XpComGraphError::Processing {
            message: format!("expected field missing: {err}"),
        })
    }
}
