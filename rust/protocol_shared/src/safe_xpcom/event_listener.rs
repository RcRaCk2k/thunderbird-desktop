/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

use nserror::nsresult;
use nsstring::nsCString;
use thin_vec::ThinVec;
use xpcom::{RefPtr, interfaces::IGraphCalendarEventListener};

use crate::safe_xpcom::{SafeListener, SafeListenerWrapper, event_description::EventDescription};

/// The data associated with a calendar event.
pub struct CalendarEventData {
    pub id: String,
    pub title: String,
    pub start_date_time: String,
    pub end_date_time: String,
    pub start_time_zone: String,
    pub end_time_zone: String,
    pub is_all_day: bool,
    pub attendee_email_addresses: Vec<String>,
    pub attendee_common_names: Vec<String>,
    pub attendee_response_statuses: Vec<String>,
    pub attendee_types: Vec<String>,
    pub description: RefPtr<EventDescription>,
    /// The display name of the event's location, or an empty string.
    pub location: String,
    /// The Graph event type, e.g. `seriesMaster` or `exception`.
    pub event_type: String,
    /// For an occurrence or exception, the ID of its series master, or an
    /// empty string.
    pub series_master_id: String,
    /// For an occurrence or exception, the start of the occurrence it
    /// replaces, or an empty string.
    pub original_start: String,
    /// For a series master, the JSON of its recurrence, or an empty string.
    pub recurrence: String,
}

/// See [`SafeListenerWrapper`].
pub type SafeGraphCalendarEventListener = SafeListenerWrapper<IGraphCalendarEventListener>;

impl SafeGraphCalendarEventListener {
    /// Convert types and forward to [`IGraphCalendarEventListener::OnEventPresent`]`.
    pub fn on_event_present(&self, data: CalendarEventData) -> nsresult {
        let id = nsCString::from(data.id);
        let title = nsCString::from(data.title);
        let start_date_time = nsCString::from(data.start_date_time);
        let end_date_time = nsCString::from(data.end_date_time);
        let start_time_zone = nsCString::from(data.start_time_zone);
        let end_time_zone = nsCString::from(data.end_time_zone);
        let location = nsCString::from(data.location);
        let event_type = nsCString::from(data.event_type);
        let series_master_id = nsCString::from(data.series_master_id);
        let original_start = nsCString::from(data.original_start);
        let recurrence = nsCString::from(data.recurrence);
        let attendee_email_addresses = into_xpcom_array(data.attendee_email_addresses);
        let attendee_common_names = into_xpcom_array(data.attendee_common_names);
        let attendee_response_statuses = into_xpcom_array(data.attendee_response_statuses);
        let attendee_types = into_xpcom_array(data.attendee_types);
        let description = data.description.clone();

        // SAFETY: all types here are safe across the Rust/C++ boundary
        unsafe {
            self.0.OnEventPresent(
                &raw const *id,
                &raw const *title,
                &raw const *start_date_time,
                &raw const *end_date_time,
                &raw const *start_time_zone,
                &raw const *end_time_zone,
                data.is_all_day,
                &raw const attendee_email_addresses,
                &raw const attendee_common_names,
                &raw const attendee_response_statuses,
                &raw const attendee_types,
                description.coerce(),
                &raw const *location,
                &raw const *event_type,
                &raw const *series_master_id,
                &raw const *original_start,
                &raw const *recurrence,
            )
        }
    }

    /// Convert types and forward to [`IGraphCalendarEventListener::OnEventDeleted`]`.
    pub fn on_event_deleted(&self, event_id: impl AsRef<str>) -> Result<(), nsresult> {
        let id = nsCString::from(event_id.as_ref());
        // SAFETY: We have converted all of the inputs into the appropriate
        // types to cross the Rust/C++ boundary.
        unsafe { self.0.OnEventDeleted(&raw const *id) }.to_result()
    }

    /// Convert types and forward to
    /// [`IGraphCalendarEventListener::OnOccurrencesCancelled`].
    pub fn on_occurrences_cancelled(
        &self,
        series_master_id: &str,
        original_start_dates: Vec<String>,
    ) -> Result<(), nsresult> {
        let series_master_id = nsCString::from(series_master_id);
        let original_start_dates = into_xpcom_array(original_start_dates);
        // SAFETY: We have converted all of the inputs into the appropriate
        // types to cross the Rust/C++ boundary.
        unsafe {
            self.0.OnOccurrencesCancelled(
                &raw const *series_master_id,
                &raw const original_start_dates,
            )
        }
        .to_result()
    }

    /// Convert types and forward to [`IGraphCalendarEventListener::OnComplete`].
    pub fn on_complete(&self, status_code: nsresult) -> nsresult {
        // SAFETY: all types here are safe across the Rust/C++ boundary
        unsafe { self.0.OnComplete(status_code) }
    }

    /// Convert types and forward to
    /// [`IGraphCalendarEventListener::OnSyncStateTokenChanged`].
    pub fn on_sync_state_token_changed(&self, sync_state_token: &str) -> Result<(), nsresult> {
        let sync_state = nsCString::from(sync_state_token);
        // SAFETY: We have converted all of the inputs into the appropriate
        // types to cross the Rust/C++ boundary.
        unsafe { self.0.OnSyncStateTokenChanged(&raw const *sync_state) }.to_result()
    }
}

impl SafeListener for SafeGraphCalendarEventListener {
    type OnSuccessArg = ();
    type OnFailureArg = ();

    fn on_success(&self, _ok: Self::OnSuccessArg) -> Result<(), nsresult> {
        self.on_complete(nserror::NS_OK).to_result()
    }

    fn on_failure<E>(&self, err: &E, _arg: Self::OnFailureArg) -> Result<(), nsresult>
    where
        for<'a> &'a E: Into<nsresult> + TryInto<&'a moz_http::Error>,
        E: std::fmt::Debug,
    {
        self.on_complete(err.into()).to_result()
    }
}

fn into_xpcom_array(strings: Vec<String>) -> ThinVec<nsCString> {
    ThinVec::from(
        strings
            .iter()
            .map(nsCString::from)
            .collect::<Vec<_>>()
            .as_slice(),
    )
}
