/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at http://mozilla.org/MPL/2.0/. */

import { SQLiteDirectory } from "resource:///modules/SQLiteDirectory.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  AddrBookCard: "resource:///modules/AddrBookCard.sys.mjs",
  GraphContactUtils: "resource:///modules/GraphContactUtils.sys.mjs",
  GraphContactsClient: "resource:///modules/GraphContactsClient.sys.mjs",
  MailServices: "resource:///modules/MailServices.sys.mjs",
  VCardProperties: "resource:///modules/VCardUtils.sys.mjs",
  clearInterval: "resource://gre/modules/Timer.sys.mjs",
  clearTimeout: "resource://gre/modules/Timer.sys.mjs",
  setInterval: "resource://gre/modules/Timer.sys.mjs",
  setTimeout: "resource://gre/modules/Timer.sys.mjs",
});

const log = console.createInstance({
  logModule: "graph.contacts",
  maxLogLevel: "Warn",
  maxLogLevelPref: "graph.contacts.loglevel",
});

/**
 * The card properties that hold the state of the synchronization:
 *  - _etag: The version of the contact on the server.
 *  - _graphId: The ID of the contact. Cards without it are not on the server.
 *  - _graphBase: The values as of the last synchronization, as JSON. A
 *      difference to the card is a local change.
 *  - _graphPending: "1" if the card has to be sent to the server.
 */
const SYNC_PROPERTIES = ["_etag", "_graphId", "_graphBase", "_graphPending"];

/** Bigger numbers of new cards are added without individual notifications. */
const MAX_SINGLE_ADDITIONS = 25;

/** Bigger numbers of changed contacts are requested as a list. */
const MAX_SINGLE_REQUESTS = 20;

/** The page sizes when requesting only the versions, or whole contacts. */
const VERSIONS_PAGE_SIZE = 500;
const CONTACTS_PAGE_SIZE = 100;

const START_DELAY_MS = 30000;
const DEFAULT_SYNC_INTERVAL_MIN = 30;

/**
 * Adds synchronization with a contact folder of a Microsoft 365 mailbox to
 * SQLiteDirectory, using the Graph API.
 *
 * Changes are saved locally first and sent to the server afterwards. If that
 * is not possible (e.g. offline), they are sent by the next synchronization.
 */
export class GraphDirectory extends SQLiteDirectory {
  #client = null;
  #isClosed = false;
  /** The timeout for the first synchronization. */
  #startTimer = null;
  #syncTimer = null;
  /** The last operation. The next one starts when it is finished. */
  #queue = Promise.resolve();
  /** A synchronization which is queued or in progress. */
  #syncPromise = null;
  /** The IDs of contacts deleted here, but not on the server yet. */
  #idsToRemove = new Set();
  /**
   * Set while saving cards on behalf of the user, not the server.
   *
   * @type {?("add"|"modify")}
   */
  #userAction = null;

  /** nsIAbDirectory */

  init(uri) {
    super.init(uri);

    this.#idsToRemove = new Set(
      this.getStringValue("graph.idsToRemove", "").split(" ").filter(Boolean)
    );

    // Don't synchronize immediately, as this code runs at start-up. A new
    // directory has no folder yet.
    if (this.#folderId && this.#syncInterval > 0) {
      this.#startTimer = lazy.setTimeout(
        () => this.syncWithServer().catch(() => {}),
        START_DELAY_MS
      );
    }
  }
  async cleanUp() {
    this.#isClosed = true;
    lazy.clearTimeout(this.#startTimer);
    lazy.clearInterval(this.#syncTimer);
    await super.cleanUp();
  }

  get propertiesChromeURI() {
    return "chrome://messenger/content/addressbook/abCardDAVProperties.xhtml";
  }
  get dirType() {
    return Ci.nsIAbManager.GRAPH_DIRECTORY_TYPE;
  }
  get supportsMailingLists() {
    // Graph gives no access to the contact lists of Outlook.
    return false;
  }

  addCard(card, withNewUID) {
    const newCard = this.#asUser("add", () => super.addCard(card, withNewUID));
    this.#pushSoon();
    return newCard;
  }
  async bulkAddCards(cards) {
    // The cards are prepared before the first asynchronous operation.
    await this.#asUser("add", () => super.bulkAddCards(cards));
    this.#pushSoon();
  }
  modifyCard(card) {
    const newCard = this.#asUser("modify", () => super.modifyCard(card));
    if (newCard.getProperty("_graphPending", "")) {
      this.#pushSoon();
    }
    return newCard;
  }
  deleteCards(cards) {
    // The cards may be older than what is stored, so don't use their ID.
    const ids = cards
      .map(card => this.loadCardProperties(card.UID).get("_graphId"))
      .filter(Boolean);
    super.deleteCards(cards);
    for (const id of ids) {
      this.#idsToRemove.add(id);
    }
    this.#saveIdsToRemove();
    this.#pushSoon();
  }
  addMailList() {
    throw Components.Exception(
      "GraphDirectory does not implement addMailList",
      Cr.NS_ERROR_NOT_IMPLEMENTED
    );
  }
  setIntValue(name, value) {
    super.setIntValue(name, value);
    if (name == "graph.syncinterval") {
      this.#scheduleNextSync();
    }
  }

  prepareToSaveCard(card, uid) {
    const properties = super.prepareToSaveCard(card, uid);
    if (this.#userAction == "add") {
      // This may be the copy of a card from another directory, or of one that
      // was deleted here. It is a new contact for the server.
      for (const name of SYNC_PROPERTIES) {
        properties.delete(name);
      }
      properties.set("_graphPending", "1");
    } else if (this.#userAction == "modify") {
      // The card may be older than the last synchronization.
      const stored = this.loadCardProperties(card.UID);
      for (const name of SYNC_PROPERTIES) {
        properties.delete(name);
        if (stored.has(name)) {
          properties.set(name, stored.get(name));
        }
      }
      if (properties.get("_vCard") != stored.get("_vCard")) {
        properties.set("_graphPending", "1");
      }
    }
    return properties;
  }

  /** Graph specific */

  get #folderId() {
    return this.getStringValue("graph.folderId", "");
  }
  get #syncInterval() {
    return this.getIntValue("graph.syncinterval", DEFAULT_SYNC_INTERVAL_MIN);
  }

  /**
   * @param {string} action - "add" or "modify".
   * @param {Function} callback - Saves cards synchronously.
   * @returns {*} The return value of the callback.
   */
  #asUser(action, callback) {
    this.#userAction = action;
    try {
      return callback();
    } finally {
      this.#userAction = null;
    }
  }

  #saveIdsToRemove() {
    this.setStringValue("graph.idsToRemove", [...this.#idsToRemove].join(" "));
  }

  #scheduleNextSync() {
    lazy.clearTimeout(this.#startTimer);
    lazy.clearInterval(this.#syncTimer);
    if (this.#syncInterval > 0 && !this.#isClosed) {
      this.#syncTimer = lazy.setInterval(
        () => this.syncWithServer().catch(() => {}),
        this.#syncInterval * 60000
      );
    }
  }

  /**
   * Runs an operation after all earlier ones. This way a contact that is just
   * being created can't be mistaken for a new one from the server.
   *
   * @param {Function} operation
   * @returns {Promise}
   */
  #enqueue(operation) {
    const promise = this.#queue.then(async () => {
      if (this.#isClosed || Services.io.offline) {
        return;
      }
      const username = this.getStringValue("graph.username", "");
      const server = lazy.GraphContactsClient.findServer(username);
      if (!server || !this.#folderId) {
        log.warn(`No account or folder for the contacts of ${username}`);
        return;
      }
      this.#client ??= new lazy.GraphContactsClient(server);

      const { UID } = this;
      Services.obs.notifyObservers(
        this,
        "addrbook-directory-request-start",
        UID
      );
      try {
        await operation();
      } catch (ex) {
        if (this.#isClosed) {
          return;
        }
        log.error("Synchronizing contacts failed.", ex);
        Services.obs.notifyObservers(this, "addrbook-directory-sync-failed");
        throw ex;
      } finally {
        if (!this.#isClosed) {
          Services.obs.notifyObservers(
            this,
            "addrbook-directory-request-end",
            UID
          );
        }
      }
    });
    this.#queue = promise.catch(() => {});
    return promise;
  }

  /**
   * Makes a request, and stops the current operation if the directory was
   * closed or deleted in the meantime.
   *
   * @param {...*} args - See GraphContactsClient.request.
   * @returns {Promise<?object>}
   */
  async #request(...args) {
    const response = await this.#client.request(...args);
    if (this.#isClosed) {
      throw new Error("The address book is closed");
    }
    return response;
  }

  /**
   * Sends all local changes, then gets all changes from the server. Also
   * restarts the timer for the next synchronization.
   *
   * @returns {Promise}
   */
  syncWithServer() {
    this.#syncPromise ??= this.#enqueue(async () => {
      await this.#push();
      await this.#pull();
      Services.obs.notifyObservers(this, "addrbook-directory-synced");
    }).finally(() => {
      this.#syncPromise = null;
      this.#scheduleNextSync();
    });
    return this.#syncPromise;
  }

  /**
   * Sends local changes to the server. If this fails, the next
   * synchronization tries again.
   */
  #pushSoon() {
    this.#enqueue(() => this.#push()).catch(() => {});
  }

  /**
   * Handles an error for a single contact.
   *
   * @param {GraphRequestError} error
   * @throws {GraphRequestError} If other requests would fail as well.
   */
  #handleRefusal(error) {
    if (!error.isRefusal) {
      throw error;
    }
    log.error("The server refused a contact.", error);
    Services.obs.notifyObservers(this, "addrbook-directory-sync-failed");
  }

  async #push() {
    for (const id of this.#idsToRemove) {
      await this.#pushDeletion(id);
    }
    const uids = [...this.cards]
      .filter(([, properties]) => properties.get("_graphPending"))
      .map(([uid]) => uid);
    for (const uid of uids) {
      // Contacts of others may turn out to be read-only on the way.
      if (this.readOnly) {
        break;
      }
      if (this.cards.has(uid)) {
        await this.#pushCard(uid);
      }
    }
  }

  /**
   * @param {string} id - The ID of a contact.
   */
  async #pushDeletion(id) {
    const path = `contacts/${encodeURIComponent(id)}`;
    try {
      await this.#request("DELETE", path);
    } catch (ex) {
      if (ex.status == 403) {
        // The mailbox is shared without the permission to change contacts.
        this.setBoolValue("readOnly", true);
        const contact = await this.#request("GET", path);
        this.#idsToRemove.delete(id);
        await this.#storeContacts([contact]);
      } else if (ex.status != 404) {
        this.#handleRefusal(ex);
        return;
      }
    }
    this.#idsToRemove.delete(id);
    this.#saveIdsToRemove();
  }

  /**
   * Creates or updates a contact on the server.
   *
   * @param {string} uid - The UID of a card.
   */
  async #pushCard(uid) {
    const card = this.getCard(uid);
    const id = card.getProperty("_graphId", "");
    const base = id ? JSON.parse(card.getProperty("_graphBase", "{}")) : null;
    const { body, sent } = lazy.GraphContactUtils.getChanges(
      card.vCardProperties,
      base
    );

    let contact = {};
    const path = `contacts/${encodeURIComponent(id)}`;
    try {
      if (!id) {
        contact = await this.#request("POST", this.#contactsPath, body);
      } else if (Object.keys(body).length) {
        contact = await this.#request("PATCH", path, body);
      }
    } catch (ex) {
      if (ex.status == 403) {
        // The mailbox is shared without the permission to change contacts.
        this.setBoolValue("readOnly", true);
        if (id) {
          contact = await this.#request("GET", path);
          this.#updateCard(uid, null, contact);
        }
      }
      this.#handleRefusal(ex);
      return;
    }

    if (this.cards.has(uid)) {
      this.#updateCard(uid, { ...base, ...sent }, contact);
    } else if (!id) {
      // The card was deleted while the contact was being created.
      this.#idsToRemove.add(contact.id);
      this.#saveIdsToRemove();
      await this.#pushDeletion(contact.id);
    }
  }

  /**
   * Gets the changes since the last synchronization from the server.
   *
   * This compares the versions of all contacts. Delta queries would need less
   * data, but they are not reliable for contacts: for some folders, they only
   * return a part of the contacts and claim to be complete.
   */
  async #pull() {
    const etags = await this.#getServerEtags();

    const localEtags = new Map();
    for (const [, properties] of this.cards) {
      if (properties.has("_graphId")) {
        localEtags.set(properties.get("_graphId"), properties.get("_etag"));
      }
    }

    if ([...localEtags.keys()].some(id => !etags.has(id))) {
      // Contacts can move between pages while these are requested, so be sure
      // that a contact is really gone.
      const secondEtags = await this.#getServerEtags();
      this.#removeCards(
        id => localEtags.has(id) && !etags.has(id) && !secondEtags.has(id)
      );
    }

    const changedIds = [...etags]
      .filter(([id, etag]) => !etag || localEtags.get(id) != etag)
      .map(([id]) => id);
    const select = `$select=${lazy.GraphContactUtils.PROPERTIES.join(",")}`;
    if (changedIds.length > MAX_SINGLE_REQUESTS) {
      await this.#forEachPage(
        `${this.#contactsPath}?${select}&$top=${CONTACTS_PAGE_SIZE}`,
        contacts => this.#storeContacts(contacts)
      );
      return;
    }

    const contacts = [];
    for (const id of changedIds) {
      try {
        contacts.push(
          await this.#request(
            "GET",
            `contacts/${encodeURIComponent(id)}?${select}`
          )
        );
      } catch (ex) {
        // The contact may have been deleted just now.
        if (ex.status != 404) {
          throw ex;
        }
      }
    }
    await this.#storeContacts(contacts);
  }

  get #contactsPath() {
    return `contactFolders/${encodeURIComponent(this.#folderId)}/contacts`;
  }

  /**
   * @returns {Promise<Map<string, string>>} The versions of all contacts on
   *   the server by their ID.
   */
  async #getServerEtags() {
    const etags = new Map();
    await this.#forEachPage(
      `${this.#contactsPath}?$select=id&$top=${VERSIONS_PAGE_SIZE}`,
      contacts => {
        for (const contact of contacts) {
          etags.set(contact.id, contact["@odata.etag"]);
        }
      }
    );
    return etags;
  }

  /**
   * @param {string} link - The first page of a list.
   * @param {function(object[]):?Promise} callback - Called for each page.
   */
  async #forEachPage(link, callback) {
    while (link) {
      const page = await this.#request("GET", link);
      await callback(page.value);
      link = page["@odata.nextLink"];
    }
  }

  /**
   * Removes cards of contacts which are not on the server any more.
   *
   * @param {function(string):boolean} filter - Called with the contact ID.
   */
  #removeCards(filter) {
    const cards = [];
    for (const [uid, properties] of this.cards) {
      const id = properties.get("_graphId");
      if (id && filter(id)) {
        cards.push(this.getCard(uid));
      }
    }
    if (cards.length) {
      super.deleteCardsInternal(cards);
    }
  }

  /**
   * Adds or updates the cards for contacts from the server.
   *
   * @param {object[]} contacts
   */
  async #storeContacts(contacts) {
    const uidsById = new Map();
    for (const [uid, properties] of this.cards) {
      if (properties.has("_graphId")) {
        uidsById.set(properties.get("_graphId"), uid);
      }
    }

    const newCards = [];
    for (const contact of contacts) {
      const uid = uidsById.get(contact.id);
      if (uid) {
        const card = this.getCard(uid);
        const etag = card.getProperty("_etag", "");
        if (!etag || etag != contact["@odata.etag"]) {
          this.#updateCard(
            uid,
            JSON.parse(card.getProperty("_graphBase", "{}")),
            contact
          );
        }
      } else if (!this.#idsToRemove.has(contact.id)) {
        const card = new lazy.AddrBookCard();
        const vCard = new lazy.VCardProperties("4.0");
        this.#applyContact(card, vCard, null, contact);
        newCards.push(card);
      }
    }

    if (newCards.length > MAX_SINGLE_ADDITIONS) {
      await super.bulkAddCardsInternal(newCards);
      lazy.MailServices.ab.clearCache();
    } else {
      for (const card of newCards) {
        super.addCardInternal(card);
      }
    }
  }

  /**
   * Updates a stored card after a response from the server.
   *
   * @param {string} uid
   * @param {?object} base - See GraphContactUtils.updateVCard.
   * @param {object} contact - The contact, or an empty object if there was
   *   nothing to send.
   */
  #updateCard(uid, base, contact) {
    const card = this.getCard(uid);
    this.#applyContact(card, card.vCardProperties, base, contact);
    super.modifyCardInternal(card);
  }

  /**
   * @param {AddrBookCard} card
   * @param {VCardProperties} vCard - The vCard to update and set on the card.
   * @param {?object} base - See GraphContactUtils.updateVCard.
   * @param {object} contact
   */
  #applyContact(card, vCard, base, contact) {
    const result = lazy.GraphContactUtils.updateVCard(vCard, base, contact);
    card.setProperty("_vCard", vCard.toVCard());
    card.setProperty("_graphBase", JSON.stringify(result.base));
    card.setProperty("_graphPending", result.isPending ? "1" : "");
    if (contact.id) {
      card.setProperty("_graphId", contact.id);
      card.setProperty("_etag", contact["@odata.etag"]);
    }
  }

  static forFile(fileName) {
    const directory = super.forFile(fileName);
    return directory instanceof GraphDirectory ? directory : undefined;
  }

  /**
   * Finds the contact folders of a Graph account.
   *
   * @param {nsIMsgIncomingServer} server
   * @param {boolean} [mayPrompt=false] - Whether to ask the user to sign in
   *   again if the current sign-in doesn't include access to contacts.
   * @returns {Promise<?object[]>} One object for each folder, as returned by
   *   CardDAVUtils.detectAddressBooks. Null if the user has to sign in first.
   */
  static async detectAddressBooks(server, mayPrompt = false) {
    const client = new lazy.GraphContactsClient(server);
    if (client.needsSignIn) {
      if (!mayPrompt) {
        return null;
      }
      await client.signIn();
    }

    const { username } = server;
    const existingIds = new Set(
      lazy.MailServices.ab.directories
        .filter(
          book =>
            book.dirType == Ci.nsIAbManager.GRAPH_DIRECTORY_TYPE &&
            book.getStringValue("graph.username", "") == username
        )
        .map(book => book.getStringValue("graph.folderId", ""))
    );
    const folders = await client.getFolders();
    return folders.map(folder => ({
      url: new URL(
        `contactFolders/${encodeURIComponent(folder.id)}`,
        client.mailboxURL
      ),
      // Most mailboxes have a folder of the same name.
      name: `${folder.name} (${username})`,
      existing: existingIds.has(folder.id),
      create() {
        const dirPrefId = lazy.MailServices.ab.newAddressBook(
          this.name,
          null,
          Ci.nsIAbManager.GRAPH_DIRECTORY_TYPE
        );
        const book = lazy.MailServices.ab.getDirectoryFromId(dirPrefId);
        book.setStringValue("graph.username", username);
        book.setStringValue("graph.folderId", folder.id);

        const directory = GraphDirectory.forFile(book.fileName);
        directory.syncWithServer().catch(() => {});
        return directory;
      },
    }));
  }
}

GraphDirectory.prototype.classID = Components.ID(
  "{6d0f8a53-3c0c-4d43-9d3f-6a4fd1f2a0b7}"
);
