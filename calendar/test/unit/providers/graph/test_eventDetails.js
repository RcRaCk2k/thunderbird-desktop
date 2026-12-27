/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this file,
 * You can obtain one at http://mozilla.org/MPL/2.0/. */

/* import-globals-from ../head.js */

/**
 * Tests that the location, description and all-day state of Graph calendar
 * events are synchronized from the server, and written when events are created
 * or modified.
 */

const { GraphCalendarBody, GraphCalendarEvent } = ChromeUtils.importESModule(
  "resource://testing-common/mailnews/GraphTypes.sys.mjs"
);
const { CalDateTime } = ChromeUtils.importESModule("resource:///modules/CalDateTime.sys.mjs");
const { CalTimezoneService } = ChromeUtils.importESModule(
  "resource:///modules/CalTimezoneService.sys.mjs"
);

const TIME_ZONE = "Europe/Berlin";

let graphServer;
let incomingServer;

add_setup(async function () {
  Services.prefs.setStringPref("calendar.timezone.local", TIME_ZONE);
  [graphServer, incomingServer] = setupBasicGraphTestServer();
});

/**
 * Run a test against a fresh, memory-backed Graph calendar.
 *
 * @param {Function} testFn - Called with the calendar.
 */
async function withCalendar(testFn) {
  graphServer.clearItems();
  const calendar = createGraphCalendar(incomingServer, false);
  try {
    await testFn(calendar);
  } finally {
    cal.manager.unregisterCalendar(calendar);
  }
}

async function refreshAndCheck(calendar) {
  calendarObserver._onLoadPromise = Promise.withResolvers();
  calendar.refresh();
  await calendarObserver._onLoadPromise.promise;
  Assert.equal(calendar.getProperty("currentStatus"), Cr.NS_OK, "the sync should succeed");
}

/**
 * Run a calendar write inside a batch, as the calendar observer expects.
 *
 * @param {calICalendar} calendar
 * @param {Function} writeFn
 */
async function inBatch(calendar, writeFn) {
  calendar.startBatch();
  try {
    return await writeFn();
  } finally {
    calendar.endBatch();
  }
}

/**
 * @param {number} year
 * @param {number} month - 0-based.
 * @param {number} day
 * @returns {calIDateTime} A date-only value.
 */
function dateOnly(year, month, day) {
  const date = new CalDateTime();
  date.resetTo(year, month, day, 0, 0, 0, cal.dtz.floating);
  date.isDate = true;
  return date;
}

add_task(async function testSyncDetails() {
  await withCalendar(async calendar => {
    graphServer.addCalendarEvent(
      calendar.id,
      new GraphCalendarEvent(
        "html-event",
        "Planning",
        { dateTime: "2039-01-15T09:00:00", timeZone: "UTC" },
        { dateTime: "2039-01-15T10:00:00", timeZone: "UTC" },
        [],
        new GraphCalendarBody("<p>Agenda: <b>budget</b></p>", "html"),
        { location: "Room 1" }
      )
    );
    graphServer.addCalendarEvent(
      calendar.id,
      new GraphCalendarEvent(
        "all-day-event",
        "Holiday",
        { dateTime: "2039-01-16T00:00:00.0000000", timeZone: TIME_ZONE },
        { dateTime: "2039-01-18T00:00:00.0000000", timeZone: TIME_ZONE },
        [],
        new GraphCalendarBody("Office closed", "text"),
        { isAllDay: true }
      )
    );

    await refreshAndCheck(calendar);

    const htmlEvent = await calendar.getItem("html-event");
    Assert.equal(htmlEvent.getProperty("LOCATION"), "Room 1", "the location should be synced");
    Assert.equal(
      htmlEvent.descriptionHTML,
      "<p>Agenda: <b>budget</b></p>",
      "an HTML body should be kept as HTML"
    );
    Assert.stringContains(
      htmlEvent.descriptionText,
      "Agenda",
      "an HTML body should also get a plain-text description"
    );
    Assert.ok(!htmlEvent.startDate.isDate, "a timed event should not be all-day");

    const allDayEvent = await calendar.getItem("all-day-event");
    Assert.equal(allDayEvent.getProperty("LOCATION"), null, "an empty location should be unset");
    Assert.equal(allDayEvent.descriptionText, "Office closed", "a text body should be synced");
    Assert.ok(allDayEvent.startDate.isDate, "an all-day event should start on a date");
    Assert.ok(allDayEvent.endDate.isDate, "an all-day event should end on a date");
    Assert.equal(
      allDayEvent.startDate.compare(dateOnly(2039, 0, 16)),
      0,
      "the all-day event should start on the right day"
    );
    Assert.equal(
      allDayEvent.endDate.compare(dateOnly(2039, 0, 18)),
      0,
      "the all-day event should keep its exclusive end day"
    );
  });
});

add_task(async function testCreateDetails() {
  await withCalendar(async calendar => {
    const event = new CalEvent();
    event.title = "Off-site";
    event.startDate = dateOnly(2039, 1, 3);
    event.endDate = dateOnly(2039, 1, 4);
    event.setProperty("LOCATION", "Lake house");
    event.descriptionText = "Bring boots";

    const added = await inBatch(calendar, () => calendar.addItem(event));

    const serverEvent = graphServer.getCalendarEvent(added.id);
    Assert.equal(serverEvent.location, "Lake house", "the location should be sent");
    Assert.deepEqual(
      serverEvent.body,
      { contentType: "text", content: "Bring boots" },
      "a plain-text description should be sent as text"
    );
    Assert.ok(serverEvent.isAllDay, "the event should be created as all-day");
    Assert.deepEqual(
      serverEvent.startDateTime,
      { dateTime: "2039-02-03T00:00:00", timeZone: TIME_ZONE },
      "an all-day start should be midnight in the user's time zone"
    );
    Assert.deepEqual(
      serverEvent.endDateTime,
      { dateTime: "2039-02-04T00:00:00", timeZone: TIME_ZONE },
      "an all-day end should be the following midnight"
    );
  });
});

add_task(async function testModifyDetails() {
  await withCalendar(async calendar => {
    const event = new CalEvent();
    event.title = "Review";
    const start = new CalDateTime();
    start.resetTo(2039, 2, 1, 14, 0, 0, CalTimezoneService.UTC);
    event.startDate = start;
    const end = start.clone();
    end.hour = 15;
    event.endDate = end;
    event.setProperty("LOCATION", "Room 2");
    event.descriptionText = "First draft";

    const added = await inBatch(calendar, () => calendar.addItem(event));

    const changed = added.clone();
    changed.deleteProperty("LOCATION");
    changed.descriptionHTML = "<p>Second <i>draft</i></p>";
    await inBatch(calendar, () => calendar.modifyItem(changed, added));

    const serverEvent = graphServer.getCalendarEvent(added.id);
    Assert.equal(serverEvent.location, "", "removing the location should clear it on the server");
    Assert.deepEqual(
      serverEvent.body,
      { contentType: "html", content: "<p>Second <i>draft</i></p>" },
      "an HTML description should be sent as HTML"
    );
    Assert.ok(!serverEvent.isAllDay, "a timed event should not become all-day");
  });
});

add_task(async function testObsoleteSyncTokenIsDropped() {
  graphServer.clearItems();
  const calendar = createGraphCalendar(incomingServer, true);
  try {
    const graphCalendar = getGraphCalendar(calendar);
    const storage = graphCalendar.offlineStorage;

    // Tokens stored before the synchronized properties were extended. Their
    // delta links would never deliver the new properties.
    const obsoleteKeys = ["graph-sync-state-token", "graph-sync-state-token-v2"];
    for (const key of obsoleteKeys) {
      storage.setMetaData(key, "https://example.invalid/old-delta-link");
    }
    storage.deleteMetaData("graph-sync-state-token-v3");
    graphCalendar.offlineStorage = storage;

    Assert.equal(graphCalendar.syncStateToken, "", "an obsolete token should not be used");
    for (const key of obsoleteKeys) {
      Assert.equal(storage.getMetaData(key), null, `the obsolete ${key} should be removed`);
    }
  } finally {
    cal.manager.unregisterCalendar(calendar);
  }
});

add_task(async function testFullSyncRemovesStaleEvents() {
  graphServer.clearItems();
  const calendar = createGraphCalendar(incomingServer, true);
  try {
    for (const id of ["kept", "gone"]) {
      graphServer.addCalendarEvent(
        calendar.id,
        new GraphCalendarEvent(
          id,
          id,
          { dateTime: "2039-04-01T09:00:00", timeZone: "UTC" },
          { dateTime: "2039-04-01T10:00:00", timeZone: "UTC" }
        )
      );
    }
    await refreshAndCheck(calendar);
    Assert.ok(await calendar.getItem("gone"), "both events should have been synced");

    // The event disappears without the local calendar learning about it
    // through a delta, then the sync starts over without a token.
    graphServer.clearItems();
    graphServer.addCalendarEvent(
      calendar.id,
      new GraphCalendarEvent(
        "kept",
        "kept, renamed",
        { dateTime: "2039-04-01T09:00:00", timeZone: "UTC" },
        { dateTime: "2039-04-01T10:00:00", timeZone: "UTC" }
      )
    );
    getGraphCalendar(calendar).resetLog();
    await refreshAndCheck(calendar);

    Assert.equal(
      (await calendar.getItem("kept"))?.title,
      "kept, renamed",
      "an event still on the server should be updated"
    );
    Assert.equal(
      await calendar.getItem("gone"),
      null,
      "an event no longer on the server should be removed by a full sync"
    );
  } finally {
    cal.manager.unregisterCalendar(calendar);
  }
});
