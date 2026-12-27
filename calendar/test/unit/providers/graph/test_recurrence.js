/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/* import-globals-from ../head.js */

/**
 * Tests that recurring Graph calendar events are synchronized with their
 * recurrence, exceptions and cancelled occurrences.
 */

const { GraphCalendarEvent } = ChromeUtils.importESModule(
  "resource://testing-common/mailnews/GraphTypes.sys.mjs"
);
const { CalDateTime } = ChromeUtils.importESModule("resource:///modules/CalDateTime.sys.mjs");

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
 * @param {string} day - YYYY-MM-DD.
 * @param {string} time - HH:MM.
 * @returns {{dateTime: string, timeZone: string}}
 */
function berlin(day, time) {
  return { dateTime: `${day}T${time}:00.0000000`, timeZone: TIME_ZONE };
}

/**
 * @param {number} year
 * @param {number} month - 0-based.
 * @param {number} day
 * @param {number} [hour]
 * @returns {calIDateTime} The given time in Berlin.
 */
function berlinDate(year, month, day, hour = 0) {
  const date = new CalDateTime();
  date.resetTo(year, month, day, hour, 0, 0, cal.timezoneService.getTimezone(TIME_ZONE));
  return date;
}

/**
 * Check the recurrence rule of an item, independent of the order of its
 * parts.
 *
 * @param {calIItemBase} item
 * @param {string} expected - The expected rule, without the property name.
 * @param {string} [message]
 */
function assertRule(item, expected, message) {
  const [rule] = item.recurrenceInfo.getRecurrenceItems();
  const parts = value => value.split(";").sort();
  Assert.deepEqual(
    parts(rule.icalString.trim().replace(/^RRULE:/, "")),
    parts(expected),
    message ?? `the rule should be ${expected}`
  );
}

/**
 * @param {calIItemBase} item
 * @returns {string[]} The starts of the occurrences in 2039, in Berlin time.
 */
function occurrenceStarts(item) {
  return item.recurrenceInfo
    .getOccurrences(berlinDate(2039, 0, 1), berlinDate(2040, 0, 1), 0)
    .map(occurrence => occurrence.startDate.getInTimezone(cal.dtz.defaultTimezone).toString());
}

/**
 * Create a weekly series on Mondays and Wednesdays at 9:00 from 3 to 19
 * January, with the occurrence of 12 January moved and renamed, and the one
 * of 17 January cancelled.
 *
 * @returns {GraphCalendarEvent}
 */
function weeklySeries() {
  return new GraphCalendarEvent(
    "weekly",
    "Stand-up",
    berlin("2039-01-03", "09:00"),
    berlin("2039-01-03", "09:30"),
    [],
    undefined,
    {
      type: "seriesMaster",
      recurrence: {
        pattern: {
          type: "weekly",
          interval: 1,
          daysOfWeek: ["monday", "wednesday"],
          firstDayOfWeek: "sunday",
        },
        range: {
          type: "endDate",
          startDate: "2039-01-03",
          endDate: "2039-01-19",
          recurrenceTimeZone: TIME_ZONE,
        },
      },
      exceptions: [
        new GraphCalendarEvent(
          "weekly-exception",
          "Stand-up (moved)",
          berlin("2039-01-12", "14:00"),
          berlin("2039-01-12", "14:30"),
          [],
          undefined,
          { location: "Room 3", originalStart: "2039-01-12T08:00:00Z" }
        ),
      ],
      cancelledDates: ["2039-01-17"],
    }
  );
}

add_task(async function testWeeklySeriesWithExceptions() {
  await withCalendar(async calendar => {
    graphServer.addCalendarEvent(calendar.id, weeklySeries());
    await refreshAndCheck(calendar);

    const item = await calendar.getItem("weekly");
    Assert.ok(item.recurrenceInfo, "the series should recur");
    assertRule(
      item,
      "FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20390119T080000Z;WKST=SU",
      "the weekly pattern and its end date should be converted"
    );
    Assert.deepEqual(
      occurrenceStarts(item),
      [
        "2039-01-03T09:00:00",
        "2039-01-05T09:00:00",
        "2039-01-10T09:00:00",
        "2039-01-12T14:00:00",
        "2039-01-19T09:00:00",
      ],
      "the exception should be moved and the cancelled occurrence left out"
    );

    const exception = item.recurrenceInfo.getExceptionFor(berlinDate(2039, 0, 12, 9));
    Assert.ok(exception, "the exception should be keyed by its original start");
    Assert.equal(exception.title, "Stand-up (moved)", "the exception should keep its title");
    Assert.equal(exception.getProperty("LOCATION"), "Room 3", "the exception has its own details");
  });
});

add_task(async function testSeriesChangesReplaceExceptions() {
  await withCalendar(async calendar => {
    graphServer.addCalendarEvent(calendar.id, weeklySeries());
    await refreshAndCheck(calendar);

    // On the server, the moved occurrence is reset and another one is
    // cancelled instead.
    const series = weeklySeries();
    series.exceptions = [];
    series.cancelledDates = ["2039-01-05"];
    graphServer.updateCalendarEvent(series);
    await refreshAndCheck(calendar);

    const item = await calendar.getItem("weekly");
    Assert.equal(
      item.recurrenceInfo.getExceptionIds().length,
      0,
      "an exception removed on the server should be removed"
    );
    Assert.deepEqual(
      occurrenceStarts(item),
      [
        "2039-01-03T09:00:00",
        "2039-01-10T09:00:00",
        "2039-01-12T09:00:00",
        "2039-01-17T09:00:00",
        "2039-01-19T09:00:00",
      ],
      "the cancellations should be those of the server"
    );
  });
});

add_task(async function testRelativeMonthlySeries() {
  await withCalendar(async calendar => {
    graphServer.addCalendarEvent(
      calendar.id,
      new GraphCalendarEvent(
        "last-friday",
        "Retrospective",
        berlin("2039-01-28", "16:00"),
        berlin("2039-01-28", "17:00"),
        [],
        undefined,
        {
          type: "seriesMaster",
          recurrence: {
            pattern: {
              type: "relativeMonthly",
              interval: 1,
              daysOfWeek: ["friday"],
              index: "last",
            },
            range: { type: "numbered", startDate: "2039-01-28", numberOfOccurrences: 3 },
          },
        }
      )
    );
    graphServer.addCalendarEvent(
      calendar.id,
      new GraphCalendarEvent(
        "first-weekday",
        "Report",
        berlin("2039-02-01", "08:00"),
        berlin("2039-02-01", "08:15"),
        [],
        undefined,
        {
          type: "seriesMaster",
          recurrence: {
            pattern: {
              type: "relativeMonthly",
              interval: 1,
              daysOfWeek: ["monday", "tuesday", "wednesday", "thursday", "friday"],
              index: "first",
            },
            range: { type: "numbered", startDate: "2039-02-01", numberOfOccurrences: 3 },
          },
        }
      )
    );
    await refreshAndCheck(calendar);

    const lastFriday = await calendar.getItem("last-friday");
    assertRule(lastFriday, "FREQ=MONTHLY;BYDAY=-1FR;COUNT=3");
    Assert.deepEqual(occurrenceStarts(lastFriday), [
      "2039-01-28T16:00:00",
      "2039-02-25T16:00:00",
      "2039-03-25T16:00:00",
    ]);

    const firstWeekday = await calendar.getItem("first-weekday");
    assertRule(
      firstWeekday,
      "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=1;COUNT=3",
      "several days in a given week should use BYSETPOS"
    );
    Assert.deepEqual(occurrenceStarts(firstWeekday), [
      "2039-02-01T08:00:00",
      "2039-03-01T08:00:00",
      "2039-04-01T08:00:00",
    ]);
  });
});

add_task(async function testYearlyAllDaySeries() {
  await withCalendar(async calendar => {
    graphServer.addCalendarEvent(
      calendar.id,
      new GraphCalendarEvent(
        "birthday",
        "Birthday",
        berlin("2039-03-14", "00:00"),
        berlin("2039-03-15", "00:00"),
        [],
        undefined,
        {
          isAllDay: true,
          type: "seriesMaster",
          recurrence: {
            pattern: { type: "absoluteYearly", interval: 1, month: 3, dayOfMonth: 14 },
            range: { type: "noEnd", startDate: "2039-03-14" },
          },
          // Midnight in Berlin, which is the previous day in UTC.
          cancelledDates: ["2040-03-14"],
          exceptions: [
            new GraphCalendarEvent(
              "birthday-exception",
              "Birthday (party)",
              berlin("2041-03-16", "00:00"),
              berlin("2041-03-17", "00:00"),
              [],
              undefined,
              { isAllDay: true, originalStart: "2041-03-13T23:00:00Z" }
            ),
          ],
        }
      )
    );
    await refreshAndCheck(calendar);

    const item = await calendar.getItem("birthday");
    Assert.ok(item.startDate.isDate, "the series should be all-day");
    assertRule(item, "FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=14");

    const occurrences = item.recurrenceInfo
      .getOccurrences(berlinDate(2039, 0, 1), berlinDate(2043, 0, 1), 0)
      .map(occurrence => [occurrence.startDate.icalString, occurrence.title]);
    Assert.deepEqual(
      occurrences,
      [
        ["20390314", "Birthday"],
        ["20410316", "Birthday (party)"],
        ["20420314", "Birthday"],
      ],
      "all-day exceptions and cancellations should be matched by date"
    );
  });
});

add_task(async function testSeriesBecomesSingleEvent() {
  await withCalendar(async calendar => {
    graphServer.addCalendarEvent(calendar.id, weeklySeries());
    await refreshAndCheck(calendar);

    graphServer.updateCalendarEvent(
      new GraphCalendarEvent(
        "weekly",
        "Stand-up",
        berlin("2039-01-03", "09:00"),
        berlin("2039-01-03", "09:30")
      )
    );
    await refreshAndCheck(calendar);

    const item = await calendar.getItem("weekly");
    Assert.equal(item.recurrenceInfo, null, "an event no longer recurring should lose its rule");
  });
});
