/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

use std::sync::Arc;

use ms_graph_tb::{
    OperationBody,
    paths::users::user_id::calendars::calendar_id::events,
    types::{
        attendee::Attendee, attendee_base::AttendeeBase, attendee_type::AttendeeType,
        email_address::EmailAddress, recipient::Recipient,
    },
};
use protocol_shared::{
    ServerType,
    client::DoOperation,
    safe_xpcom::{SafeExchangeSimpleOperationListener, UseLegacyFallback},
};

use crate::{
    client::{XpComGraphClient, calendar_event_fields::CalendarEventFields},
    error::XpComGraphError,
};

struct DoCreateCalendarEvent {
    calendar_id: String,
    fields: CalendarEventFields,
    attendee_email_addresses: Vec<String>,
    attendee_common_names: Vec<String>,
    attendee_types: Vec<String>,
}

impl<ServerT: ServerType> DoOperation<XpComGraphClient<ServerT>, XpComGraphError>
    for DoCreateCalendarEvent
{
    const NAME: &'static str = "create calendar event";
    type Okay = String;
    type Listener = SafeExchangeSimpleOperationListener;

    async fn do_operation(
        &mut self,
        client: &XpComGraphClient<ServerT>,
    ) -> Result<Self::Okay, XpComGraphError> {
        // Validate the input array lengths.
        if (self.attendee_common_names.len() != self.attendee_email_addresses.len())
            || (self.attendee_types.len() != self.attendee_email_addresses.len())
        {
            log::error!("The number of attendee names, addresses and types do not match");
            return Err(XpComGraphError::from(nserror::NS_ERROR_UNEXPECTED));
        }

        let attendees: Vec<Attendee> = self
            .attendee_email_addresses
            .iter()
            .zip(&self.attendee_common_names)
            .zip(&self.attendee_types)
            .map(|((email, common_name), type_str)| Attendee {
                attendee_base: AttendeeBase {
                    r#type: Some(match type_str.as_str() {
                        "required" => AttendeeType::Required,
                        "optional" => AttendeeType::Optional,
                        "resource" => AttendeeType::Resource,
                        _ => {
                            log::warn!(
                                "Invalid attendee type '{}', defaulting to required",
                                type_str
                            );
                            AttendeeType::Required
                        }
                    }),
                    recipient: Recipient {
                        email_address: Some(EmailAddress {
                            address: Some(Some(email.clone())),
                            name: Some(Some(common_name.clone())),
                        }),
                    },
                },
                ..Default::default()
            })
            .collect();

        let mut event = self.fields.to_graph_event();
        event.attendees = Some(attendees);

        let base_url = client.base_api_url()?.to_string();
        let request = events::Post::new(
            base_url,
            client.user_id().clone(),
            self.calendar_id.clone(),
            OperationBody::JSON(event),
        );
        let event_id = client
            .send_request_json_response(request, Default::default())
            .await?
            .outlook_item
            .entity
            .id
            .ok_or(XpComGraphError::Processing {
                message: "Newly created event ID is missing.".to_string(),
            })?;

        Ok(event_id)
    }

    fn into_success_arg(
        self,
        event_id: Self::Okay,
    ) -> <Self::Listener as protocol_shared::safe_xpcom::SafeListener>::OnSuccessArg {
        (std::iter::once(event_id), UseLegacyFallback::No).into()
    }

    fn into_failure_arg(
        self,
    ) -> <Self::Listener as protocol_shared::safe_xpcom::SafeListener>::OnFailureArg {
    }
}

impl<ServerT: ServerType> XpComGraphClient<ServerT> {
    pub(crate) async fn create_calendar_event(
        self: Arc<XpComGraphClient<ServerT>>,
        calendar_id: String,
        fields: CalendarEventFields,
        attendee_email_addresses: Vec<String>,
        attendee_common_names: Vec<String>,
        attendee_types: Vec<String>,
        listener: SafeExchangeSimpleOperationListener,
    ) {
        let operation = DoCreateCalendarEvent {
            calendar_id,
            fields,
            attendee_email_addresses,
            attendee_common_names,
            attendee_types,
        };
        operation.handle_operation(&self, &listener).await;
    }
}
