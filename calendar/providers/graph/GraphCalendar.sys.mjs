/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { cal } from "resource:///modules/calendar/calUtils.sys.mjs";
import { CalAttendee } from "resource:///modules/CalAttendee.sys.mjs";
import { CalEvent } from "resource:///modules/CalEvent.sys.mjs";
import { MailServices } from "resource:///modules/MailServices.sys.mjs";
import { CalRecurrenceInfo } from "resource:///modules/CalRecurrenceInfo.sys.mjs";
import { graphRecurrenceToRule, onDayOf } from "resource:///modules/GraphRecurrence.sys.mjs";

const lazy = {};
ChromeUtils.defineLazyGetter(lazy, "log", () => {
  return console.createInstance({
    logModule: "calendar",
    maxLogLevel: "Warn",
    maxLogLevelPref: "calendar.loglevel",
  });
});

/**
 * Parses a Graph date and its time zone.
 *
 * @param {string} value - The Graph `dateTime` value.
 * @param {string} timeZone - A time zone recognized by the calendar time zone
 *   service, such as a Windows or IANA identifier.
 * @param {boolean} isAllDay - Whether or not the event is an all day event.
 * @returns {calIDateTime} The parsed date and time.
 * @throws {Components.Exception} If the date or time zone is unsupported.
 */
function graphDateTime(value, timeZone, isAllDay) {
  const zone = cal.timezoneService.getTimezone(timeZone);
  // Accept YYYY-MM-DDTHH:mm:ss, optional fractional seconds, and an optional
  // Z or numeric offset. The parser drops fractional seconds.
  if (
    !zone ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?$/.test(value)
  ) {
    throw new Components.Exception("Invalid Graph date or time zone", Cr.NS_ERROR_INVALID_ARG);
  }
  const date = cal.dtz.fromRFC3339(value, zone);
  if (!date) {
    throw new Components.Exception(`Invalid Graph date: ${value}`, Cr.NS_ERROR_INVALID_ARG);
  }

  date.isDate = isAllDay;
  if (date.isDate) {
    date.timezone = cal.dtz.floating;
  }

  return date;
}

/**
 * Turn the start or end of a Graph all-day event (midnight in some time zone)
 * into a date-only value, which is how all-day events are represented in
 * Thunderbird.
 *
 * @param {calIDateTime} date
 * @returns {calIDateTime}
 */
function toAllDayDate(date) {
  const allDay = date.clone();
  allDay.isDate = true;
  allDay.timezone = cal.dtz.floating;
  return allDay;
}

/**
 * Convert a Thunderbird date into the `dateTime` and `timeZone` values Graph
 * expects.
 *
 * Graph has no date-only or floating values: an all-day event is midnight to
 * midnight in a named time zone, and a floating time needs a time zone too.
 * Both are therefore expressed in the user's default time zone.
 *
 * @param {calIDateTime} date
 * @returns {{dateTime: string, timeZone: string}}
 */
function toGraphDateTime(date) {
  if (date.isDate) {
    const day = `${String(date.year).padStart(4, "0")}-${String(date.month + 1).padStart(
      2,
      "0"
    )}-${String(date.day).padStart(2, "0")}`;
    return { dateTime: `${day}T00:00:00`, timeZone: cal.dtz.defaultTimezone.tzid };
  }
  if (date.timezone.isFloating) {
    return { dateTime: date.toString(), timeZone: cal.dtz.defaultTimezone.tzid };
  }
  return { dateTime: date.toString(), timeZone: date.timezone.toString() };
}

/**
 * Collect the properties of an item that are written to the server when it
 * is created or modified, in the argument order of
 * `IGraphCalendarClient.createCalendarEvent()`/`updateCalendarEvent()`
 * (after the IDs).
 *
 * @param {calIItemBase} item
 * @returns {Array} title, start, start time zone, end, end time zone, whether
 *   the item is all-day, and the description.
 */
function graphEventFields(item) {
  const start = toGraphDateTime(item.startDate);
  const end = toGraphDateTime(item.endDate);
  // Only send HTML if the item actually carries an HTML description; the
  // `descriptionHTML` getter would otherwise upconvert the plain text.
  const altrep = item.getPropertyParameter("DESCRIPTION", "ALTREP");
  const hasHtml = !!altrep?.startsWith("data:text/html,");
  const description = (hasHtml ? item.descriptionHTML : item.descriptionText) ?? "";
  return [
    item.title ?? "",
    start.dateTime,
    start.timeZone,
    end.dateTime,
    end.timeZone,
    item.startDate.isDate,
    new GraphEventDescription(
      description,
      hasHtml
        ? Ci.IGraphEventDescription.ContentTypeHTML
        : Ci.IGraphEventDescription.ContentTypeText
    ),
  ];
}

/**
 * Collect the attendee arguments of `IGraphCalendarClient.createCalendarEvent()`.
 *
 * @param {calIAttendee[]} attendees
 * @returns {Array<string[]>} email addresses, common names and types.
 */
function graphAttendeeFields(attendees) {
  return [
    attendees.map(attendee => cal.email.removeMailTo(attendee.id)),
    attendees.map(attendee => attendee.commonName || ""),
    attendees.map(attendee => mapAttendeeRole(attendee.role)),
  ];
}

/**
 * Make sure that both the start and the end of an all-day event are dates, and
 * that it lasts at least one day.
 *
 * @param {calIItemBase} item - A mutable item.
 */
function normalizeAllDay(item) {
  if (!item.startDate.isDate && !item.endDate.isDate) {
    return;
  }
  const startDate = item.startDate.clone();
  const endDate = item.endDate.clone();
  // Setting isDate automatically sets H:M:S to 0:0:0.
  startDate.isDate = endDate.isDate = true;
  if (endDate.compare(startDate) <= 0) {
    endDate.resetTo(
      startDate.year,
      startDate.month,
      startDate.day + 1,
      0,
      0,
      0,
      startDate.timezone
    );
    endDate.isDate = true;
  }
  item.startDate = startDate;
  item.endDate = endDate;
}

/**
 * Set the properties of an event (or an exception of a recurring event) from
 * the data reported by the sync.
 *
 * @param {calIEvent} event - A mutable event.
 * @param {object} details - The values passed to `onEventPresent()`.
 */
function applyEventDetails(event, details) {
  event.title = details.title;
  event.startDate = graphDateTime(details.startDateTime, details.startTimeZone, details.isAllDay);
  event.endDate = graphDateTime(details.endDateTime, details.endTimeZone, details.isAllDay);

  event.setProperty("LOCATION", details.location || null);
  if (details.description.contentType == Ci.IGraphEventDescription.ContentTypeHTML) {
    event.descriptionHTML = details.description.content || null;
  } else {
    event.descriptionText = details.description.content || null;
  }

  const { attendeeEmailAddresses, attendeeCommonNames, attendeeResponseStatuses, attendeeTypes } =
    details;
  if (
    ![attendeeCommonNames, attendeeResponseStatuses, attendeeTypes].every(
      a => a.length === attendeeEmailAddresses.length
    )
  ) {
    throw new Components.Exception("Attendee data length mismatch", Cr.NS_ERROR_UNEXPECTED);
  }

  event.removeAllAttendees();

  for (const [email, commonName, status, type] of Iterator.zip([
    attendeeEmailAddresses,
    attendeeCommonNames,
    attendeeResponseStatuses,
    attendeeTypes,
  ])) {
    const newAttendee = new CalAttendee();
    newAttendee.id = email;
    newAttendee.commonName = commonName;
    newAttendee.role = mapGraphType(type);
    newAttendee.participationStatus = mapGraphResponseStatus(status);
    event.addAttendee(newAttendee);
  }
}

/**
 * Get the recurrence ID of the occurrence an exception replaces.
 *
 * @param {string} originalStart - The Graph `originalStart` of the exception,
 *   a date and time with offset.
 * @param {calIDateTime} seriesStart - The start of the series master.
 * @returns {calIDateTime} The original start in the time zone of the series,
 *   or as a date for an all-day series.
 */
function graphRecurrenceId(originalStart, seriesStart) {
  const utc = graphDateTime(originalStart, "UTC");
  if (seriesStart.isDate) {
    // All-day occurrences start at midnight in the time zone the series was
    // created in, which is not kept; assume it is the user's.
    return toAllDayDate(utc.getInTimezone(cal.dtz.defaultTimezone));
  }
  return utc.getInTimezone(seriesStart.timezone);
}

/**
 * Metadata key under which the delta sync state token is stored.
 *
 * The properties a delta sync returns are fixed by the `$select` of its first
 * request and carried along in every delta link. Whenever that selection
 * changes, the key is changed too, so that calendars synced with an older
 * selection start over with a full sync instead of never receiving the new
 * properties.
 */
const SYNC_TOKEN_METADATA_KEY = "graph-sync-state-token-v3";

/**
 * Metadata keys of sync state tokens from earlier property selections.
 */
const OBSOLETE_SYNC_TOKEN_METADATA_KEYS = ["graph-sync-state-token", "graph-sync-state-token-v2"];

/**
 * The description/body of an event in a Graph calendar.
 *
 * This class is used to synchronize changes that originated locally and are
 * shared with a `GraphCalendar` in the form of `calIItemBase` objects.
 */
class GraphEventDescription {
  QueryInterface = ChromeUtils.generateQI(["IGraphEventDescription"]);

  #content;

  #contentType;

  /**
   * @param {string} content
   * @param {number} contentType - One of the `ContentType*` constants of
   *   `IGraphEventDescription`.
   */
  constructor(content, contentType) {
    this.#content = content;
    this.#contentType = contentType;
  }

  /**
   * The string representation of the event description.
   *
   * @type {string}
   * @readonly
   */
  get content() {
    return this.#content;
  }

  /**
   * The description's content type.
   */
  get contentType() {
    return this.#contentType;
  }
}

/**
 * GraphCalendar class implementing calICalendar
 */
export class GraphCalendar extends cal.provider.BaseClass {
  QueryInterface = ChromeUtils.generateQI(["calICalendar", "calIChangeLog", "IGraphCalendar"]);

  /**
   * @type {calICalendar}
   */
  #memoryCalendar;

  /**
   * @type {GraphCalendarObserver}
   */
  #observer;

  #offlineStorage;

  /**
   * @type {calIOperation | null}
   */
  #syncOperation;

  #syncStateToken;

  /**
   * Constructor for GraphCalendar.
   */
  constructor() {
    super();
    this.initProviderBase();
    this.#memoryCalendar = null;
    this.#observer = null;
    this.#syncOperation = null;
    this.syncStateToken = "";
    this.resetMemoryCalendar();
  }

  /**
   * Get the preferred underlying calendar to apply operations to.
   *
   * @returns {calICalendar}
   */
  get backingCalendar() {
    return this.#offlineStorage || this.#memoryCalendar;
  }

  resetMemoryCalendar() {
    this.#memoryCalendar = Cc["@mozilla.org/calendar/calendar;1?type=memory"].createInstance(
      Ci.calICalendar
    );

    this.#memoryCalendar.superCalendar = this;
    this.#observer = new GraphCalendarObserver(this);
    this.#memoryCalendar.addObserver(this.#observer); // XXX Not removed
  }

  get memoryCalendar() {
    return this.#memoryCalendar;
  }

  get username() {
    return this.getProperty("username");
  }

  set username(username) {
    this.setProperty("username", username);
  }

  get location() {
    return this.getProperty("location");
  }

  set location(location) {
    this.setProperty("location", location);
  }

  get syncStateToken() {
    return this.#syncStateToken;
  }

  /**
   * @param {string} token
   */
  set syncStateToken(token) {
    this.#syncStateToken = token;
    this.offlineStorage?.setMetaData(SYNC_TOKEN_METADATA_KEY, token);
  }

  get offlineStorage() {
    return this.#offlineStorage;
  }

  /**
   * @param {calISyncWriteCalendar} offlineStorage
   */
  set offlineStorage(offlineStorage) {
    this.#offlineStorage = offlineStorage;
    for (const key of OBSOLETE_SYNC_TOKEN_METADATA_KEYS) {
      if (offlineStorage.getMetaData(key)) {
        offlineStorage.deleteMetaData(key);
      }
    }
    this.#syncStateToken = offlineStorage.getMetaData(SYNC_TOKEN_METADATA_KEY) || "";
  }

  resetLog() {
    this.syncStateToken = "";
    this.#offlineStorage?.deleteMetaData(SYNC_TOKEN_METADATA_KEY);
  }

  /**
   * Get the calendar type.
   *
   * @returns {string}
   */
  get type() {
    return "graph";
  }

  /**
   * Get the provider ID.
   *
   * @returns {string}
   */
  get providerID() {
    return null;
  }

  /**
   * Get the super calendar.
   *
   * @returns {calICalendar}
   */
  get superCalendar() {
    return this;
  }

  set superCalendar(_value) {}

  /**
   * Get whether refresh is supported.
   *
   * @returns {boolean}
   */
  get canRefresh() {
    return !this.#offlineStorage;
  }

  /**
   * Get scheduling support.
   *
   * @returns {boolean}
   */
  get supportsScheduling() {
    return false;
  }

  /**
   * Get scheduling support object.
   *
   * @returns {calISchedulingSupport}
   */
  getSchedulingSupport() {
    throw new Components.Exception("getSchedulingSupport", Cr.NS_ERROR_NOT_IMPLEMENTED);
  }

  /**
   * Called by the cached calendar wrapping this one (`CalCachedCalendar`)
   * with the result of the next `adoptItem()`, so that it can store the item
   * in its cache.
   *
   * @type {?Function}
   */
  _cachedAdoptItemCallback = null;

  /**
   * Like `_cachedAdoptItemCallback`, for the next `modifyItem()`.
   *
   * @type {?Function}
   */
  _cachedModifyItemCallback = null;

  /**
   * Whether this calendar is wrapped by a cached calendar, which keeps the
   * local copy of the items written through it up to date itself.
   *
   * @type {boolean}
   */
  get #isCached() {
    return !!this.#offlineStorage;
  }

  /**
   * Get the attendees of a new item that the server should know about.
   *
   * The server makes the user the organizer of any event it creates, and
   * invites the attendees in the user's name. That must not happen for the
   * meetings of someone else, e.g. when accepting an invitation received by
   * email or importing an event.
   *
   * @param {calIItemBase} item
   * @returns {calIAttendee[]}
   */
  #invitableAttendees(item) {
    const organizerId = item.organizer?.id?.toLowerCase();
    const ownIds = [this.getProperty("organizerId"), `mailto:${this.username}`];
    if (organizerId && !ownIds.some(id => id?.toLowerCase() == organizerId)) {
      return [];
    }
    return item.getAttendees();
  }

  /**
   * Add an item to the calendar.
   *
   * @param {calIItemBase} item - Item to add
   * @returns {Promise<calIItemBase>}
   */
  async addItem(item) {
    return this.adoptItem(item.clone());
  }

  /**
   * Adopt an item (without cloning).
   *
   * The item is created on the server, which assigns its ID and sends
   * invitations to the attendees.
   *
   * @param {calIItemBase} item - Item to adopt
   * @returns {Promise<calIItemBase>}
   */
  async adoptItem(item) {
    const cacheCallback = this._cachedAdoptItemCallback;
    this._cachedAdoptItemCallback = null;

    const localId = item.id;
    const newItem = item.isMutable ? item : item.clone();
    try {
      normalizeAllDay(newItem);
      const listener = new GraphOperationListener();
      this.#getClient().createCalendarEvent(
        this.id,
        ...graphEventFields(newItem),
        ...graphAttendeeFields(this.#invitableAttendees(newItem)),
        newItem.getProperty("LOCATION") ?? "",
        listener
      );
      const newIds = await listener.promise;
      if (newIds.length != 1) {
        throw new Components.Exception(
          `Unexpected number of created IDs: ${newIds.length}`,
          Cr.NS_ERROR_UNEXPECTED
        );
      }
      newItem.id = newIds[0];
    } catch (error) {
      await cacheCallback?.(
        this,
        error.result ?? Cr.NS_ERROR_FAILURE,
        Ci.calIOperationListener.ADD,
        localId,
        error
      );
      throw error;
    }

    if (cacheCallback) {
      await cacheCallback(this, Cr.NS_OK, Ci.calIOperationListener.ADD, newItem.id, newItem);
    } else if (this.#isCached) {
      // An item created while offline is being sent to the server. It is
      // cached under the ID it was given locally, which the server replaces.
      const offlineItem = localId ? await this.backingCalendar.getItem(localId) : null;
      if (offlineItem && localId != newItem.id) {
        await this.backingCalendar.deleteItem(offlineItem);
        await this.backingCalendar.addItem(newItem);
      }
    } else {
      await this.backingCalendar.addItem(newItem);
    }
    return newItem;
  }

  /**
   * Modify an existing item.
   *
   * The title, start, end, location and description of the item are sent to
   * the server; other changes are only kept locally until the next sync
   * replaces them.
   *
   * @param {calIItemBase} newItem - New item version
   * @param {?calIItemBase} oldItem - Old item version. May be null when the
   *   cached calendar replays a change made while offline.
   * @returns {Promise<calIItemBase>}
   */
  async modifyItem(newItem, oldItem) {
    const cacheCallback = this._cachedModifyItemCallback;
    this._cachedModifyItemCallback = null;

    const modifiedItem = newItem.clone();
    try {
      if (!newItem.id || (oldItem && newItem.id != oldItem.id)) {
        throw new Components.Exception(
          "modifyItem requires an existing item with an unchanged ID",
          Cr.NS_ERROR_INVALID_ARG
        );
      }
      normalizeAllDay(modifiedItem);
      const listener = new GraphOperationListener();
      this.#getClient().updateCalendarEvent(
        this.id,
        modifiedItem.id,
        ...graphEventFields(modifiedItem),
        modifiedItem.getProperty("LOCATION") ?? "",
        listener
      );
      await listener.promise;
    } catch (error) {
      await cacheCallback?.(
        this,
        error.result ?? Cr.NS_ERROR_FAILURE,
        Ci.calIOperationListener.MODIFY,
        newItem.id,
        error
      );
      throw error;
    }

    if (cacheCallback) {
      await cacheCallback(
        this,
        Cr.NS_OK,
        Ci.calIOperationListener.MODIFY,
        modifiedItem.id,
        modifiedItem
      );
    } else if (!this.#isCached) {
      await this.backingCalendar.modifyItem(modifiedItem, oldItem);
    }
    return modifiedItem;
  }

  /**
   * Delete an item.
   *
   * @param {calIItemBase} item - Item to delete
   * @returns {Promise<void>}
   */
  async deleteItem(item) {
    if (!item?.id) {
      throw new Components.Exception("deleteItem requires an item ID", Cr.NS_ERROR_INVALID_ARG);
    }
    const listener = new GraphOperationListener();
    this.#getClient().deleteCalendarEvent(this.id, item.id, listener);
    await listener.promise;
    // A cached calendar removes the item from its cache itself.
    if (!this.#isCached) {
      await this.backingCalendar.deleteItem(item);
    }
  }

  /**
   * Get the Graph client shared with the mail account this calendar belongs
   * to.
   *
   * @returns {IGraphCalendarClient}
   */
  #getClient() {
    return MailServices.protocolClient
      .getClient("graph", this.location, this.username)
      .QueryInterface(Ci.IGraphCalendarClient);
  }

  /**
   * Get a single item by ID.
   *
   * @param {string} id - Item UID
   * @returns {Promise<calIItemBase|null>}
   */
  async getItem(id) {
    return await this.backingCalendar.getItem(id);
  }

  /**
   * Get items with filters.
   *
   * @param {number} itemFilter - Filter flags
   * @param {number} count - Max items to return
   * @param {calIDateTime} rangeStart - Range start time
   * @param {calIDateTime} rangeEnd - Range end time (exclusive)
   * @returns {ReadableStream<calIItemBase>}
   */
  getItems(itemFilter, count, rangeStart, rangeEnd) {
    return this.backingCalendar.getItems(itemFilter, count, rangeStart, rangeEnd);
  }

  /**
   * Get items as array.
   *
   * @param {number} itemFilter - Filter flags
   * @param {number} count - Max items to return
   * @param {calIDateTime} rangeStart - Range start time
   * @param {calIDateTime} rangeEndEx - Range end time (exclusive)
   * @returns {Promise<Array<calIItemBase>>}
   */
  async getItemsAsArray(itemFilter, count, rangeStart, rangeEndEx) {
    return this.backingCalendar.getItemsAsArray(itemFilter, count, rangeStart, rangeEndEx);
  }

  /**
   * Refresh the calendar.
   *
   * @returns {calIOperation}
   */
  refresh() {
    return this.replayChangesOn(null);
  }

  /**
   * @param {calIGenericOperationListener | null} changeLogListener
   * @returns {calIOperation}
   */
  replayChangesOn(changeLogListener) {
    if (this.#syncOperation?.isPending) {
      this.#syncOperation.addListener(changeLogListener);
      return this.#syncOperation;
    }

    const client = MailServices.protocolClient
      .getClient("graph", this.location, this.username)
      .QueryInterface(Ci.IGraphCalendarClient);
    const listener = new EventSyncListener(this, !this.syncStateToken);
    listener.addListener(changeLogListener);
    this.#syncOperation = listener;
    this.startBatch();

    try {
      client.syncCalendarEvents(this.id, listener, this.syncStateToken);
    } catch (error) {
      listener.onComplete(error?.result ?? Cr.NS_ERROR_FAILURE);
    }
    return listener;
  }

  /**
   * Notify this calendar that a refresh has completed.
   *
   * @param {number} status - A Components.results result
   * @param {*} errorDetail - Error information to pass to
   *   `notifyOperationComplete`
   * @param {bool} notifyOnLoad - Whether the observer's `onLoad` should be
   *   invoked here; false if it will be handled elsewhere
   */
  notifyRefreshComplete(status, errorDetail, notifyOnLoad) {
    this.#syncOperation = null;
    this.notifyOperationComplete(null, status, Ci.calIOperationListener.GET, null, errorDetail);

    if (notifyOnLoad) {
      this.#observer.onLoad(this);
    }
  }
}

/**
 *
 */
class EventSyncListener extends cal.data.OperationGroup {
  QueryInterface = ChromeUtils.generateQI(["IGraphCalendarEventListener", "calIOperation"]);

  #calendar = null;

  /**
   * Resolves after all the queued changes for this sync have finished.
   *
   * @type {Promise<void>}
   */
  #pendingChanges = Promise.resolve();

  /**
   * Stores the first error encountered as #pendingChanges apply. Once set,
   * prevents further changes from attempting.
   */
  #pendingError = null;

  /**
   * The sync state token from this sync. This isn't committed back to the
   * calendar until the local operations have all succeeded.
   *
   * @type {string | null}
   */
  #nextSyncStateToken = null;

  /**
   * Additional listeners that will need to be notified of completion.
   *
   * @type {Set<calIGenericOperationListener>}
   */
  #additionalListeners = new Set();

  /**
   * Whether this is a full sync (started without a sync state token), in which
   * the server reports every event that exists rather than only changes.
   *
   * @type {boolean}
   */
  #isFullSync;

  /**
   * IDs of the events reported as present during a full sync.
   *
   * @type {Set<string>}
   */
  #presentIds = new Set();

  /**
   * @param {GraphCalendar} calendar
   * @param {boolean} isFullSync - Whether the sync starts without a sync state
   *   token.
   */
  constructor(calendar, isFullSync) {
    super();
    this.#calendar = calendar;
    this.#isFullSync = isFullSync;
  }

  #queueChange(callback) {
    this.#pendingChanges = this.#pendingChanges.then(async () => {
      if (this.#pendingError) {
        return;
      }

      try {
        await callback();
      } catch (error) {
        if (!this.#pendingError) {
          this.#pendingError = error;
        }
      }
    });
  }

  /**
   * Handle the presence of a calendar event.
   *
   * The arrays represent attributes of a single object and must be
   * of the same length.
   *
   * @param {string} id
   * @param {string} title
   * @param {string} startDateTime
   * @param {string} endDateTime
   * @param {string} startTimeZone
   * @param {string} endTimeZone
   * @param {boolean} isAllDay
   * @param {string[]} attendeeEmailAddresses
   * @param {string[]} attendeeCommonNames
   * @param {string[]} attendeeResponseStatuses
   * @param {string[]} attendeeTypes
   * @param {IGraphEventDescription} description
   */
  onEventPresent(
    id,
    title,
    startDateTime,
    endDateTime,
    startTimeZone,
    endTimeZone,
    isAllDay,
    attendeeEmailAddresses,
    attendeeCommonNames,
    attendeeResponseStatuses,
    attendeeTypes,
    description,
    location,
    eventType,
    seriesMasterId,
    originalStart,
    recurrence
  ) {
    const details = {
      title,
      startDateTime,
      endDateTime,
      startTimeZone,
      endTimeZone,
      location,
      description,
      isAllDay,
      attendeeEmailAddresses,
      attendeeCommonNames,
      attendeeResponseStatuses,
      attendeeTypes,
    };

    if (eventType == "occurrence") {
      // Unmodified occurrences are fully described by their series.
      return;
    }
    if (eventType == "exception") {
      this.#queueChange(() => this.#applyException(seriesMasterId, originalStart, details));
      return;
    }

    this.#presentIds.add(id);
    this.#queueChange(async () => {
      const oldEvent = await this.#calendar.backingCalendar.getItem(id);
      const newEvent = oldEvent?.clone() ?? new CalEvent();
      newEvent.id = id;
      applyEventDetails(newEvent, details);

      // The recurrence is rebuilt from scratch: the exceptions and cancelled
      // occurrences of a series are reported again after its master.
      newEvent.recurrenceInfo = null;
      if (eventType == "seriesMaster" && recurrence) {
        try {
          const recurrenceInfo = new CalRecurrenceInfo(newEvent);
          recurrenceInfo.appendRecurrenceItem(
            graphRecurrenceToRule(JSON.parse(recurrence), newEvent.startDate)
          );
          newEvent.recurrenceInfo = recurrenceInfo;
        } catch (error) {
          // Rather show the first occurrence than nothing at all.
          lazy.log.warn(`Unsupported recurrence of Graph event ${id}: ${recurrence}`, error);
        }
      }

      if (oldEvent) {
        await this.#calendar.backingCalendar.modifyItem(newEvent, oldEvent);
      } else {
        await this.#calendar.backingCalendar.addItem(newEvent);
      }
    });
  }

  /**
   * Store an exception of a recurring series in its series master.
   *
   * @param {string} seriesMasterId
   * @param {string} originalStart - The start of the occurrence the exception
   *   replaces.
   * @param {object} details - The properties of the exception, as passed to
   *   `applyEventDetails()`.
   */
  async #applyException(seriesMasterId, originalStart, details) {
    const oldParent = await this.#calendar.backingCalendar.getItem(seriesMasterId);
    if (!oldParent?.recurrenceInfo) {
      lazy.log.warn(`Exception of unknown recurring Graph event ${seriesMasterId}`);
      return;
    }
    const newParent = oldParent.clone();
    const recurrenceId = graphRecurrenceId(originalStart, newParent.startDate);
    const exception = newParent.recurrenceInfo.getOccurrenceFor(recurrenceId).clone();
    applyEventDetails(exception, details);
    newParent.recurrenceInfo.modifyException(exception, true);
    await this.#calendar.backingCalendar.modifyItem(newParent, oldParent);
  }

  /**
   * Handle the cancelled occurrences of a recurring series.
   *
   * @param {string} seriesMasterId
   * @param {string[]} originalStartDates - The days (YYYY-MM-DD) on which the
   *   cancelled occurrences would have started.
   */
  onOccurrencesCancelled(seriesMasterId, originalStartDates) {
    if (!originalStartDates.length) {
      return;
    }
    this.#queueChange(async () => {
      const oldParent = await this.#calendar.backingCalendar.getItem(seriesMasterId);
      if (!oldParent?.recurrenceInfo) {
        lazy.log.warn(`Cancelled occurrences of unknown recurring Graph event ${seriesMasterId}`);
        return;
      }
      const newParent = oldParent.clone();
      for (const day of originalStartDates) {
        newParent.recurrenceInfo.removeOccurrenceAt(onDayOf(day, newParent.startDate));
      }
      await this.#calendar.backingCalendar.modifyItem(newParent, oldParent);
    });
  }

  onEventDeleted(id) {
    this.#queueChange(async () => {
      const eventToDelete = await this.#calendar.backingCalendar.getItem(id);
      if (eventToDelete) {
        await this.#calendar.backingCalendar.deleteItem(eventToDelete);
      }
      // No else/error case, to be more lenient with items deleted in prior
      // partially successful syncs that are being retried.
    });
  }

  onSyncStateTokenChanged(syncStateToken) {
    this.#nextSyncStateToken = syncStateToken;
  }

  onComplete(status) {
    // Do the pending work in an async context.
    void this.#finish(status).catch(error => {
      lazy.log.error("Unexpected rejection from Graph sync #finish", error);
    });
  }

  async #finish(status) {
    let finalStatus = status;
    let errorDetail = null;

    if (!Components.isSuccessCode(status) && !this.#pendingError) {
      this.#pendingError = { result: status, message: "protocol handler encountered an error" };
    }

    try {
      await this.#pendingChanges;
      if (this.#pendingError) {
        throw this.#pendingError;
      }

      if (Components.isSuccessCode(status)) {
        if (this.#isFullSync) {
          await this.#removeEventsNotPresent();
        }
        if (!this.#nextSyncStateToken) {
          throw new Components.Exception(
            "Successful delta sync without a delta link",
            Cr.NS_ERROR_UNEXPECTED
          );
        }
        this.#calendar.syncStateToken = this.#nextSyncStateToken;
      }
    } catch (error) {
      finalStatus = error.result || Cr.NS_ERROR_FAILURE;
      errorDetail = error;
    }

    this.#calendar.endBatch();
    this.notifyCompleted(finalStatus);

    try {
      this.#calendar.notifyRefreshComplete(
        finalStatus,
        errorDetail,
        this.#additionalListeners.size == 0
      );
    } catch (error) {
      lazy.log.error("Failed to notify Graph refresh listener", error);
    }

    for (const listener of this.#additionalListeners) {
      try {
        listener.onResult(this, finalStatus);
      } catch (error) {
        lazy.log.error("Failed to notify Graph replay listener", error);
      }
    }
  }

  /**
   * After a successful full sync, remove local events the server no longer
   * has. A full sync only reports existing events, so events deleted on the
   * server since the local copy was last updated (e.g. before an obsolete sync
   * state token was dropped) would otherwise linger.
   */
  async #removeEventsNotPresent() {
    const backingCalendar = this.#calendar.backingCalendar;
    const localItems = await backingCalendar.getItemsAsArray(
      Ci.calICalendar.ITEM_FILTER_TYPE_ALL,
      0,
      null,
      null
    );
    for (const item of localItems) {
      if (!this.#presentIds.has(item.id)) {
        await backingCalendar.deleteItem(item);
      }
    }
  }

  cancel(_status) {
    // No-op; the Rust implementation doesn't currently support cancellation.
  }

  /**
   * Adds an additional listener that will be notified on completion.
   *
   * @param {calIGenericOperationListener | null} listener
   */
  addListener(listener) {
    if (listener) {
      this.#additionalListeners.add(listener);
    }
  }
}

/**
 * Listener that turns the callbacks of a simple Graph client operation into a
 * promise, which resolves with the IDs reported on success and rejects if the
 * operation fails.
 *
 * @implements {IExchangeSimpleOperationListener}
 * @implements {IExchangeFallibleOperationListener}
 */
class GraphOperationListener {
  QueryInterface = ChromeUtils.generateQI([
    "IExchangeSimpleOperationListener",
    "IExchangeFallibleOperationListener",
  ]);

  #deferred = Promise.withResolvers();

  /**
   * A promise for the IDs reported by the operation.
   *
   * @type {Promise<string[]>}
   */
  get promise() {
    return this.#deferred.promise;
  }

  /**
   * Notify that the operation was successful.
   *
   * @param {string[]} newIds
   * @param {boolean} _useLegacyFallback
   */
  onOperationSuccess(newIds, _useLegacyFallback) {
    this.#deferred.resolve(newIds);
  }

  /**
   * Notify that the operation failed.
   *
   * @param {nsresult} status
   */
  onOperationFailure(status) {
    this.#deferred.reject(new Components.Exception("Graph calendar operation failed", status));
  }
}

/**
 * @implements {calIObserver}
 */
class GraphCalendarObserver {
  #calendar = null;

  constructor(calendar) {
    this.#calendar = calendar;
  }

  onStartBatch(aCalendar) {
    this.#calendar.observers.notify("onStartBatch", [aCalendar]);
  }

  onEndBatch(aCalendar) {
    this.#calendar.observers.notify("onEndBatch", [aCalendar]);
  }

  onLoad(aCalendar) {
    this.#calendar.observers.notify("onLoad", [aCalendar]);
  }

  onAddItem(aItem) {
    this.#calendar.observers.notify("onAddItem", [aItem]);
  }

  onModifyItem(aNewItem, aOldItem) {
    this.#calendar.observers.notify("onModifyItem", [aNewItem, aOldItem]);
  }

  onDeleteItem(aDeletedItem) {
    this.#calendar.observers.notify("onDeleteItem", [aDeletedItem]);
  }

  onError(_aCalendar, aErrNo, aMessage) {
    this.#calendar.readOnly = true;
    this.#calendar.notifyError(aErrNo, aMessage);
  }

  onPropertyChanged(aCalendar, aName, aValue, aOldValue) {
    this.#calendar.observers.notify("onPropertyChanged", [aCalendar, aName, aValue, aOldValue]);
  }

  onPropertyDeleting(aCalendar, aName) {
    this.#calendar.observers.notify("onPropertyDeleting", [aCalendar, aName]);
  }
}

/**
 * Map from Graph API response status strings to calIAttendee participation
 * status strings.
 *
 * @param {string} graphResponseStatus
 * @returns {string}
 */
function mapGraphResponseStatus(graphResponseStatus) {
  switch (graphResponseStatus) {
    case "none":
      return "NEEDS-ACTION";
    case "organizer":
    case "accepted":
      return "ACCEPTED";
    case "tentativelyAccepted":
      return "TENTATIVE";
    case "declined":
      return "DECLINED";
    case "notResponded":
    default:
      return "NEEDS-ACTION";
  }
}

/**
 * Map from Graph API attendee type strings to calIAttendee role strings.
 *
 * @param {string} graphType
 * @returns {string}
 */
function mapGraphType(graphType) {
  switch (graphType) {
    case "required":
      return "REQ-PARTICIPANT";
    case "optional":
      return "OPT-PARTICIPANT";
    default:
      return "NON-PARTICIPANT";
  }
}

/**
 * Map from calIAttendee role strings to Graph API attendee type strings.
 *
 * @param {string} attendeeRole
 * @returns {string}
 */
function mapAttendeeRole(attendeeRole) {
  switch (attendeeRole) {
    case "REQ-PARTICIPANT":
    case "CHAIR":
      return "required";
    case "OPT-PARTICIPANT":
      return "optional";
    default:
      return "resource";
  }
}
