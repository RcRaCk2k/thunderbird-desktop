/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this file,
 * You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Tests that a Graph account can represent a Microsoft 365 shared mailbox
 * while authenticating as a different (delegating) user.
 *
 * The account's `username` is the shared mailbox, which the Graph client
 * addresses as `/users/{username}/...`. Its `oauth2.username` names the
 * delegating user, whose stored OAuth token must be used to sign in - the
 * shared mailbox itself never has a token of its own.
 */

const { NetworkTestUtils } = ChromeUtils.importESModule(
  "resource://testing-common/mailnews/NetworkTestUtils.sys.mjs"
);
const { OAuth2TestUtils } = ChromeUtils.importESModule(
  "resource://testing-common/mailnews/OAuth2TestUtils.sys.mjs"
);

const LoginInfo = Components.Constructor(
  "@mozilla.org/login-manager/loginInfo;1",
  Ci.nsILoginInfo,
  "init"
);

const HOSTNAME = "test.test";
const SHARED_MAILBOX = "shared@example.com";
const DELEGATE = "delegate@example.com";

/** @type {GraphServer} */
var graphServer;
/** @type {nsIMsgIncomingServer} */
var incomingServer;

add_setup(async function () {
  do_get_profile();

  graphServer = new GraphServer();
  graphServer.start();
  NetworkTestUtils.configureProxy(HOSTNAME, 8080, graphServer.port);

  const oAuth2Server = await OAuth2TestUtils.startServer();
  oAuth2Server.grantedScope = "test_mail";
  // Only the delegating user has a stored sign-in.
  await Services.logins.addLoginAsync(
    new LoginInfo(
      `oauth://${HOSTNAME}`,
      null,
      "test_mail",
      DELEGATE,
      "refresh_token",
      "",
      ""
    )
  );

  const account = MailServices.accounts.createAccount();
  account.addIdentity(MailServices.accounts.createIdentity());
  account.incomingServer = MailServices.accounts.createIncomingServer(
    SHARED_MAILBOX,
    HOSTNAME,
    "graph"
  );
  incomingServer = account.incomingServer;
  incomingServer.setStringValue(
    "ews_url",
    `http://127.0.0.1:${graphServer.port}/`
  );
  incomingServer.authMethod = Ci.nsMsgAuthMethod.OAuth2;
  incomingServer.setStringValue("oauth2.username", DELEGATE);

  registerCleanupFunction(async () => {
    MailServices.protocolClient.shutdownTestClients();
    incomingServer.shutdown();
    incomingServer.QueryInterface(Ci.IExchangeIncomingServer);
    await TestUtils.waitForCondition(
      () => !incomingServer.protocolClientRunning,
      "waiting for the Graph client to shut down"
    );
    MailServices.accounts.removeAccount(account, false);
    NetworkTestUtils.clearProxy();
    OAuth2TestUtils.stopServer();
    graphServer.stop();
    await Services.logins.removeAllLoginsAsync();
  });
});

/**
 * The shared-mailbox account signs in with the delegating user's token.
 */
add_task(async function testLogonUsesDelegateToken() {
  const listener = new PromiseTestUtils.PromiseUrlListener();
  incomingServer.verifyLogon(listener, false);
  await listener.promise;

  const logins = await Services.logins.searchLoginsAsync({
    origin: `oauth://${HOSTNAME}`,
  });
  Assert.deepEqual(
    logins.map(login => login.username),
    [DELEGATE],
    "no separate sign-in should have been stored for the shared mailbox"
  );
});

/**
 * Mailbox operations target the shared mailbox, not the delegating user.
 */
add_task(async function testRequestsTargetSharedMailbox() {
  const client = MailServices.protocolClient.createTestClient(
    "graph",
    incomingServer.getStringValue("ews_url"),
    incomingServer
  );

  const folderIds = new Set();
  const deferred = Promise.withResolvers();
  const listener = {
    QueryInterface: ChromeUtils.generateQI([
      "IExchangeFolderListener",
      "IExchangeFallibleOperationListener",
    ]),
    onNewRootFolder() {},
    onFolderCreated(id) {
      folderIds.add(id);
    },
    onFolderUpdated(id) {
      if (!folderIds.has(id)) {
        throw Components.Exception("", Cr.NS_MSG_ERROR_FOLDER_MISSING);
      }
    },
    onFolderDeleted() {},
    onSyncStateTokenChanged() {},
    onSuccess() {
      deferred.resolve();
    },
    onOperationFailure(err) {
      deferred.reject(new Error(`syncFolderHierarchy failed: ${err}`));
    },
  };
  const accountInfo = {
    QueryInterface: ChromeUtils.generateQI(["IExchangeAccountInfo"]),
    getCurrentFolderIds: () => Array.from(folderIds),
  };

  graphServer.lastRequestedUserId = null;
  client.syncFolderHierarchy(accountInfo, listener, null);
  await deferred.promise;

  Assert.equal(
    graphServer.lastRequestedUserId,
    SHARED_MAILBOX,
    "the folder sync should address the shared mailbox"
  );
  Assert.greater(folderIds.size, 0, "folders should have been synced");
});
