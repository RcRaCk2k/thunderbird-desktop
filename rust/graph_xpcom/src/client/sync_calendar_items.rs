/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

use std::sync::Arc;

use ms_graph_tb::{
    Expand, Select, notnull,
    odata::ExpandOptions,
    pagination::{DeltaItem, DeltaResponse},
    paths::users::user_id::calendars::calendar_id::events::{self, event_id},
    types::{
        attendee_type::AttendeeType,
        body_type::BodyType,
        event::{Event, EventExpand, EventSelection},
        event_type::EventType,
        response_type::ResponseType,
    },
};
use protocol_shared::{
    EXCHANGE_MAX_PAGE_SIZE, ServerType,
    client::DoOperation,
    safe_xpcom::{
        event_description::{EventDescription, EventDescriptionContentType},
        event_listener::{CalendarEventData, SafeGraphCalendarEventListener},
    },
};

use crate::{client::XpComGraphClient, error::XpComGraphError};

/// The event properties requested by the sync, for events as well as for the
/// exceptions of recurring series.
///
/// The selection is part of every delta link, so changing it requires changing
/// the key the sync state token is stored under in `GraphCalendar.sys.mjs`.
const SYNCED_PROPERTIES: &[EventSelection] = &[
    EventSelection::Subject,
    EventSelection::Start,
    EventSelection::End,
    EventSelection::Attendees,
    EventSelection::Location,
    EventSelection::Body,
    EventSelection::IsAllDay,
    EventSelection::Type,
    EventSelection::SeriesMasterId,
    EventSelection::OriginalStart,
    EventSelection::Recurrence,
];

struct DoSyncCalendarItems<'a> {
    pub listener: &'a SafeGraphCalendarEventListener,
    pub calendar_id: String,
    pub sync_state_token: Option<String>,
}

impl DoSyncCalendarItems<'_> {
    /// Report the exceptions and cancelled occurrences of a recurring series.
    ///
    /// Neither is part of the delta response, which only contains series
    /// masters and single events, so they are fetched with the series master.
    /// Failing to do so is not fatal: the series itself has already been
    /// reported and stays usable, only without its exceptions.
    async fn sync_series_details<ServerT: ServerType>(
        &self,
        client: &XpComGraphClient<ServerT>,
        master_id: &str,
    ) {
        if let Err(err) = self.try_sync_series_details(client, master_id).await {
            log::warn!("failed to get the exceptions of recurring event {master_id}: {err:?}");
        }
    }

    async fn try_sync_series_details<ServerT: ServerType>(
        &self,
        client: &XpComGraphClient<ServerT>,
        master_id: &str,
    ) -> Result<(), XpComGraphError> {
        let base_url = client.base_api_url()?;
        let mut request = event_id::Get::new(
            base_url.to_string(),
            client.user_id().clone(),
            self.calendar_id.clone(),
            master_id.to_string(),
        );
        request.select([EventSelection::CancelledOccurrences]);
        let mut exception_options = ExpandOptions::new();
        exception_options.select(SYNCED_PROPERTIES.iter().copied());
        request.expand([EventExpand::ExceptionOccurrences(exception_options)]);
        let master = client
            .send_request_json_response(request, Default::default())
            .await?;

        for exception in master.exception_occurrences.unwrap_or_default() {
            let mut data = calendar_event_data(exception)?;
            // Make sure the exception is attributed to the series it was
            // fetched with, even if the server leaves these out.
            data.event_type = EventType::Exception.to_string();
            data.series_master_id = master_id.to_string();
            self.listener.on_event_present(data).to_result()?;
        }

        let cancelled_dates = master
            .cancelled_occurrences
            .unwrap_or_default()
            .iter()
            .filter_map(|occurrence_id| cancelled_occurrence_date(occurrence_id))
            .collect();
        self.listener
            .on_occurrences_cancelled(master_id, cancelled_dates)
            .map_err(XpComGraphError::from)
    }
}

impl<ServerT: ServerType> DoOperation<XpComGraphClient<ServerT>, XpComGraphError>
    for DoSyncCalendarItems<'_>
{
    const NAME: &'static str = "sync calendar";
    type Okay = ();
    type Listener = SafeGraphCalendarEventListener;

    async fn do_operation(
        &mut self,
        client: &XpComGraphClient<ServerT>,
    ) -> Result<Self::Okay, XpComGraphError> {
        let mut response = match self.sync_state_token {
            Some(ref token) => {
                let mut request = events::delta::GetDelta::try_from(token.as_str())?;
                request.set_max_page_size(EXCHANGE_MAX_PAGE_SIZE);
                client
                    .send_request_json_response(request, Default::default())
                    .await?
            }
            None => {
                let base_url = client.base_api_url()?;
                let mut request = events::delta::Get::new(
                    base_url.to_string(),
                    client.user_id().clone(),
                    self.calendar_id.clone(),
                );
                request.set_max_page_size(EXCHANGE_MAX_PAGE_SIZE);
                request.select(SYNCED_PROPERTIES.iter().copied());
                client
                    .send_request_json_response(request, Default::default())
                    .await?
            }
        };

        loop {
            let events = response.extract_response();

            for event in events {
                match event {
                    DeltaItem::Present(event) => {
                        let data = calendar_event_data(event)?;
                        let is_series_master =
                            data.event_type == EventType::SeriesMaster.to_string();
                        let master_id = data.id.clone();
                        self.listener.on_event_present(data).to_result()?;
                        if is_series_master {
                            self.sync_series_details(client, &master_id).await;
                        }
                    }
                    DeltaItem::Removed(event) => {
                        let event_id = event.id().to_string();
                        log::debug!("Deleting event with id {event_id}");
                        self.listener.on_event_deleted(event_id)?;
                    }
                }
            }
            match response {
                DeltaResponse::NextLink { mut next_page, .. } => {
                    next_page.set_max_page_size(EXCHANGE_MAX_PAGE_SIZE);
                    response = client
                        .send_request_json_response(next_page, Default::default())
                        .await?;
                }
                DeltaResponse::DeltaLink { delta_link, .. } => {
                    self.listener.on_sync_state_token_changed(&delta_link)?;
                    self.sync_state_token = Some(delta_link);
                    break;
                }
            }
        }

        Ok(())
    }

    fn into_success_arg(self, _ok: Self::Okay) {}

    fn into_failure_arg(self) {}
}

impl<ServerT: ServerType> XpComGraphClient<ServerT> {
    pub(crate) async fn sync_calendar_items(
        self: Arc<XpComGraphClient<ServerT>>,
        listener: SafeGraphCalendarEventListener,
        calendar_id: String,
        sync_state_token: Option<String>,
    ) {
        let operation = DoSyncCalendarItems {
            listener: &listener,
            calendar_id,
            sync_state_token,
        };

        operation.handle_operation(&self, &listener).await;
    }
}

/// Convert a Graph event into the data reported to the calendar.
fn calendar_event_data(event: Event) -> Result<CalendarEventData, XpComGraphError> {
    let id = event
        .outlook_item
        .entity
        .id
        .ok_or(XpComGraphError::Processing {
            message: "Event ID is not present.".to_string(),
        })?;
    let title = match event.subject {
        notnull!(title) => title,
        _ => String::new(),
    };

    let start = event.start.ok_or(XpComGraphError::Processing {
        message: "Event start time not present.".to_string(),
    })?;
    let end = event.end.ok_or(XpComGraphError::Processing {
        message: "Event end time not present.".to_string(),
    })?;

    let start_date_time = start.date_time.ok_or(XpComGraphError::Processing {
        message: "Event start dateTime not present.".to_string(),
    })?;
    let end_date_time = end.date_time.ok_or(XpComGraphError::Processing {
        message: "Event end dateTime not present.".to_string(),
    })?;

    let location = event
        .location
        .and_then(|location| location.display_name.flatten())
        .unwrap_or_default();
    // From manual testing, events that are created without specifying a
    // description come down with empty HTML descriptions (even those created
    // via the API without specifying a `body` object), so an empty description
    // is not an error.
    let description = match event.body {
        Some(body) => EventDescription::new(
            body.content.flatten().unwrap_or_default(),
            match body.content_type {
                Some(BodyType::Html) => EventDescriptionContentType::Html,
                _ => EventDescriptionContentType::Text,
            },
        ),
        None => EventDescription::new(String::new(), EventDescriptionContentType::Text),
    };
    let is_all_day = event.is_all_day.flatten().unwrap_or(false);

    let event_type = event
        .r#type
        .unwrap_or(EventType::SingleInstance)
        .to_string();
    let series_master_id = event.series_master_id.flatten().unwrap_or_default();
    let original_start = event.original_start.flatten().unwrap_or_default();
    let recurrence = match event.recurrence {
        Some(recurrence) => {
            serde_json::to_string(&recurrence).map_err(|err| XpComGraphError::Processing {
                message: format!("Failed to serialize event recurrence: {err}"),
            })?
        }
        None => String::new(),
    };

    let attendees = event.attendees.unwrap_or_default();
    let mut attendee_email_addresses = Vec::with_capacity(attendees.len());
    let mut attendee_common_names = Vec::with_capacity(attendees.len());
    let mut attendee_response_statuses = Vec::with_capacity(attendees.len());
    let mut attendee_types = Vec::with_capacity(attendees.len());

    for attendee in attendees {
        let email_address =
            attendee
                .attendee_base
                .recipient
                .email_address
                .ok_or(XpComGraphError::Processing {
                    message: "Missing identity information for meeting attendee.".to_string(),
                })?;
        // The only thing we'll hard require here is the address. We'll try and
        // use sensible defaults for everything else.
        let address_value = match email_address.address {
            notnull!(value) => Ok(value),
            _ => Err(XpComGraphError::Processing {
                message: "Missing email address value.".to_string(),
            }),
        }?;
        attendee_email_addresses.push(address_value.clone());

        let common_name = match email_address.name {
            notnull!(name) => name,
            _ => address_value,
        };
        attendee_common_names.push(common_name);

        attendee_response_statuses.push(
            attendee
                .status
                .and_then(|s| s.response)
                .map_or(ResponseType::None.to_string(), |s| s.to_string()),
        );

        attendee_types.push(
            attendee
                .attendee_base
                .r#type
                .map_or(AttendeeType::Optional.to_string(), |t| t.to_string()),
        );
    }

    Ok(CalendarEventData {
        id,
        title,
        start_date_time,
        end_date_time,
        start_time_zone: start
            .time_zone
            .flatten()
            .unwrap_or_else(|| "UTC".to_string()),
        end_time_zone: end.time_zone.flatten().unwrap_or_else(|| "UTC".to_string()),
        location,
        description,
        is_all_day,
        event_type,
        series_master_id,
        original_start,
        recurrence,
        attendee_email_addresses,
        attendee_common_names,
        attendee_response_statuses,
        attendee_types,
    })
}

/// Extract the date of a cancelled occurrence from its ID.
///
/// Graph reports cancelled occurrences of a series as IDs of the form
/// `OID.{series master ID}.{YYYY-MM-DD}`, the date being the day on which the
/// occurrence would have started.
fn cancelled_occurrence_date(occurrence_id: &str) -> Option<String> {
    let (_, date) = occurrence_id.rsplit_once('.')?;
    let is_date = date.len() == 10
        && date.char_indices().all(|(i, c)| match i {
            4 | 7 => c == '-',
            _ => c.is_ascii_digit(),
        });
    if is_date {
        Some(date.to_string())
    } else {
        log::warn!("unexpected cancelled occurrence ID {occurrence_id}");
        None
    }
}
