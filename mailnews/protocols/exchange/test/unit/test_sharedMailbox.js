/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this file,
 * You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Tests that a Graph account can be pointed at a Microsoft 365 shared mailbox
 * by configuring a base URL of the form `.../v1.0/users/{smtp-address}` - as
 * either the dedicated `graph_base_url` override or directly as `ews_url` - and
 * that a bare endpoint still addresses the signed-in user's own mailbox
 * (`.../v1.0/me`) for backwards compatibility.
 *
 * Each case performs a fresh initial folder-hierarchy sync (no stored sync
 * state), which is the only request whose target is derived from the configured
 * base URL; delta links returned by the server carry the mailbox from then on.
 */

const SHARED_MAILBOX = "shared@example.com";

/** @type {GraphServer} */
var graphServer;
/** @type {nsIMsgIncomingServer} */
var incomingServer;
/** @type {IExchangeClient} */
var graphClient;

/**
 * Minimal IExchangeFolderListener that resolves once a folder-hierarchy sync
 * completes (or rejects on failure), tracking which folder ids it has seen so
 * that "updated" callbacks for unknown folders are reported as missing.
 */
class FolderSyncListener {
  QueryInterface = ChromeUtils.generateQI([
    "IExchangeFolderListener",
    "IExchangeFallibleOperationListener",
  ]);

  constructor() {
    this._known = new Set();
    this._deferred = Promise.withResolvers();
  }

  onNewRootFolder() {}
  onFolderCreated(id) {
    this._known.add(id);
  }
  onFolderUpdated(id) {
    if (!this._known.has(id)) {
      // Graph doesn't distinguish created from updated, so signal "unknown"
      // to make the client fall back to `onFolderCreated`.
      throw Components.Exception("", Cr.NS_MSG_ERROR_FOLDER_MISSING);
    }
  }
  onFolderDeleted() {}
  onSyncStateTokenChanged() {}
  onSuccess() {
    this._deferred.resolve();
  }
  onOperationFailure(err) {
    this._deferred.reject(new Error(`syncFolderHierarchy failed: ${err}`));
  }
}

/** Run a fresh initial folder-hierarchy sync and return the addressed mailbox. */
async function initialSyncMailbox() {
  graphServer.lastAddressedMailbox = null;
  const listener = new FolderSyncListener();
  graphClient.syncFolderHierarchy(listener, null);
  await listener._deferred.promise;
  return graphServer.lastAddressedMailbox;
}

add_setup(function () {
  [graphServer, incomingServer] = setupBasicGraphTestServer();

  graphClient = Cc["@mozilla.org/messenger/graph-client;1"].createInstance(
    Ci.IExchangeClient
  );
  graphClient.initialize(
    incomingServer.getStringValue("ews_url"),
    incomingServer
  );
});

add_task(async function testGraphBaseUrlOverrideTargetsSharedMailbox() {
  incomingServer.setStringValue(
    "graph_base_url",
    `http://127.0.0.1:${graphServer.port}/v1.0/users/${SHARED_MAILBOX}`
  );

  Assert.equal(
    await initialSyncMailbox(),
    SHARED_MAILBOX,
    "the initial Graph request should target the shared mailbox"
  );
});

add_task(async function testEwsUrlAloneCanTargetSharedMailbox() {
  incomingServer.setStringValue("graph_base_url", "");
  incomingServer.setStringValue(
    "ews_url",
    `http://127.0.0.1:${graphServer.port}/v1.0/users/${SHARED_MAILBOX}/`
  );

  Assert.equal(
    await initialSyncMailbox(),
    SHARED_MAILBOX,
    "a shared-mailbox ews_url should be used verbatim as the base"
  );
});

add_task(async function testBareEndpointFallsBackToMe() {
  incomingServer.setStringValue("graph_base_url", "");
  incomingServer.setStringValue(
    "ews_url",
    `http://127.0.0.1:${graphServer.port}/`
  );

  Assert.equal(
    await initialSyncMailbox(),
    "me",
    "a bare endpoint should still address the signed-in user's mailbox"
  );
});
