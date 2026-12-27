/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

use ms_graph_tb::{
    notnull,
    types::{
        body_type::BodyType, date_time_time_zone::DateTimeTimeZone, event::Event,
        item_body::ItemBody, location::Location,
    },
};
use protocol_shared::safe_xpcom::event_description::{
    EventDescription, EventDescriptionContentType,
};
use xpcom::RefPtr;

/// The properties of a calendar event that Thunderbird writes to the server
/// when creating or updating an event.
pub(crate) struct CalendarEventFields {
    pub title: String,
    pub start_date_time: String,
    pub start_timezone: String,
    pub end_date_time: String,
    pub end_timezone: String,
    pub is_all_day: bool,
    pub description: RefPtr<EventDescription>,
    pub location: String,
}

impl CalendarEventFields {
    /// Build the Graph [`Event`] carrying these properties.
    ///
    /// Every property is always set, so that clearing a value in Thunderbird
    /// (e.g. removing the location) also clears it on the server.
    pub(crate) fn to_graph_event(&self) -> Event {
        Event {
            subject: notnull!(self.title.clone()),
            start: Some(DateTimeTimeZone {
                date_time: Some(self.start_date_time.clone()),
                time_zone: notnull!(self.start_timezone.clone()),
            }),
            end: Some(DateTimeTimeZone {
                date_time: Some(self.end_date_time.clone()),
                time_zone: notnull!(self.end_timezone.clone()),
            }),
            location: Some(Location {
                display_name: notnull!(self.location.clone()),
                ..Default::default()
            }),
            body: Some(ItemBody {
                content: notnull!(self.description.content.clone()),
                content_type: Some(match self.description.content_type {
                    EventDescriptionContentType::Html => BodyType::Html,
                    EventDescriptionContentType::Text => BodyType::Text,
                }),
            }),
            is_all_day: notnull!(self.is_all_day),
            ..Default::default()
        }
    }
}
