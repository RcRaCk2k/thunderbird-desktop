/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getLazyTemplate } from "moz-src:///comm/mail/base/content/modules/TemplateLoader.mjs";
import templateMarkup from "../../templates/email-exchange-type.html" with { type: "text" };
import { AccountHubStep } from "./account-hub-step.mjs";
import "chrome://messenger/content/tb-banner.mjs"; // eslint-disable-line import-x/no-unassigned-import
import "./account-hub-radio-card-large.mjs"; // eslint-disable-line import-x/no-unassigned-import
import "./account-hub-input.mjs"; // eslint-disable-line import-x/no-unassigned-import
import "./account-hub-select.mjs"; // eslint-disable-line import-x/no-unassigned-import
import "./account-hub-checkbox.mjs"; // eslint-disable-line import-x/no-unassigned-import

const { AccountConfig } = ChromeUtils.importESModule(
  "resource:///modules/accountcreation/AccountConfig.sys.mjs"
);
const { InputSanitizer } = ChromeUtils.importESModule(
  "resource:///modules/accountcreation/InputSanitizer.sys.mjs"
);
const { OAuth2Providers } = ChromeUtils.importESModule(
  "resource:///modules/OAuth2Providers.sys.mjs"
);

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  openLinkExternally: "resource:///modules/LinkHelper.sys.mjs",
});

const GRAPH_URL_ORIGIN = "https://graph.microsoft.com";

const EXCHANGE_TYPE_FROM_CONFIG = {
  exchange: "ews",
  ews: "ews",
  graph: "graph",
};

const UNSELECTED_AUTH_METHOD = "";

const EXCHANGE_AUTH_METHODS = [
  Ci.nsMsgAuthMethod.passwordCleartext,
  Ci.nsMsgAuthMethod.NTLM,
  Ci.nsMsgAuthMethod.OAuth2,
];

/**
 * Account Hub Email Exchange type choice and config form.
 *
 * @tagname email-exchange-type
 */
class EmailExchangeType extends AccountHubStep {
  /** @type {DocumentFragment} */
  static template;
  static {
    getLazyTemplate(this, templateMarkup);
  }

  /**
   * The current account configuration.
   *
   * @type {AccountConfig}
   */
  #currentConfig = new AccountConfig();

  /**
   * The form for the Exchange type step.
   *
   * @type {HTMLFormElement}
   */
  #form;

  /**
   * The username input.
   *
   * @type {AccountHubInput}
   */
  #usernameInput;

  /**
   * The account type radio cards.
   *
   * @type {NodeListOf<HTMLElement>}
   */
  #accountTypeCards;

  /**
   * The Authentication Method select.
   *
   * @type {AccountHubSelect}
   */
  #authenticationSelect;

  /**
   * Warning shown when OAuth is selected for an unsupported Exchange service
   * URL.
   *
   * @type {import("chrome://messenger/content/tb-banner.mjs").Banner}
   */
  #unsupportedOAuthBanner;

  /**
   * The container for default and custom OAuth settings.
   *
   * @type {HTMLElement}
   */
  #oauthOptions;

  /**
   * The checkbox for using default OAuth settings.
   *
   * @type {HTMLInputElement}
   */
  #defaultOauthCheckbox;

  /**
   * The custom OAuth settings.
   *
   * @type {HTMLElement}
   */
  #oauthCustomOptions;

  /**
   * The custom OAuth tenant ID input.
   *
   * @type {AccountHubInput}
   */
  #oauthTenantInput;

  /**
   * The custom OAuth application ID input.
   *
   * @type {AccountHubInput}
   */
  #oauthApplicationInput;

  /**
   * The available authentication options.
   *
   * @type {object}
   */
  #authenticationOptions;

  /**
   * The selected Exchange account type.
   *
   * @type {string}
   */
  #selectedAccountType = "";

  /**
   * The last authentication method selected for EWS.
   *
   * @type {string}
   */
  #ewsAuthenticationMethod = UNSELECTED_AUTH_METHOD;

  /**
   * Row wrapping the "reuse existing sign-in" dropdown.
   *
   * @type {HTMLElement}
   */
  #existingConnectionRow;

  /**
   * Dropdown listing usernames that already have an OAuth token for this
   * provider, so it can be reused instead of signing in again.
   *
   * @type {AccountHubSelect}
   */
  #existingConnectionSelect;

  /**
   * Wrapper around the username, authentication method and custom OAuth
   * fields. Hidden while an existing sign-in is picked from the dropdown,
   * since those are then fully determined.
   *
   * @type {HTMLElement}
   */
  #manualAuthFields;

  /**
   * Number of reusable existing sign-ins currently offered.
   *
   * @type {number}
   */
  #existingConnectionCount = 0;

  connectedCallback() {
    if (this.hasConnected) {
      return;
    }
    this.hasConnected = true;

    super.connectedCallback();

    const template = this.ownerDocument.importNode(
      EmailExchangeType.template,
      true
    );
    this.appendChild(template);

    this.#form = this.querySelector("#exchangeTypeForm");
    this.#usernameInput = this.querySelector("#exchangeTypeUsername");
    this.#authenticationSelect = this.querySelector(
      "#exchangeTypeAuthentication"
    );
    this.#unsupportedOAuthBanner = this.querySelector(
      "#exchangeTypeUnsupportedOAuthBanner"
    );
    this.#accountTypeCards = this.querySelectorAll(
      "account-hub-radio-card-large"
    );
    this.#authenticationOptions = {
      selectOption: this.querySelector("#incomingAuthMethodSelectOption"),
      normalPassword: this.querySelector("#incomingAuthMethodCleartext"),
      ntlm: this.querySelector("#incomingAuthMethodNtlm"),
      oauth2: this.querySelector("#incomingAuthMethodOAuth2"),
    };
    this.#oauthOptions = this.querySelector("#exchangeTypeOauthOptions");
    this.#defaultOauthCheckbox = this.querySelector(
      "#exchangeTypeDefaultOauth"
    );
    this.#oauthCustomOptions = this.querySelector("#exchangeTypeOauthCustom");
    this.#oauthTenantInput = this.querySelector("#exchangeTypeOauthTenant");
    this.#oauthApplicationInput = this.querySelector("#exchangeTypeOauthApp");
    this.#existingConnectionRow = this.querySelector(
      "#exchangeTypeExistingConnectionRow"
    );
    this.#existingConnectionSelect = this.querySelector(
      "#exchangeTypeExistingConnection"
    );
    this.#manualAuthFields = this.querySelector(
      "#exchangeTypeManualAuthFields"
    );
    this.#authenticationSelect.select.ariaControlsElements = [
      this.#oauthOptions,
    ];
    this.#defaultOauthCheckbox.setAriaControlsElements(
      this.#oauthTenantInput,
      this.#oauthApplicationInput
    );

    this.#form.addEventListener("change", this);
    this.#form.addEventListener("input", this);
    this.querySelector("#advancedConfigurationExchange").addEventListener(
      "click",
      this
    );
    this.#unsupportedOAuthBanner.addEventListener("click", this);

    this.#updateAuthenticationOptions();
    this.#checkFormValidity();
  }

  handleEvent(event) {
    switch (event.type) {
      case "change":
        if (event.target?.id === "exchangeTypeExistingConnection") {
          this.#onExistingConnectionSelected();
          break;
        }
        this.#updateAuthenticationOptions();
        break;
      case "input":
        this.#checkFormValidity();
        break;
      case "click": {
        if (event.currentTarget.id === "advancedConfigurationExchange") {
          this.dispatchEvent(
            new CustomEvent("advanced-config", {
              bubbles: true,
            })
          );
          break;
        }

        const oauthSupportLink = event.target.closest(
          'a[data-l10n-name="oauth-support-link"]'
        );
        if (oauthSupportLink) {
          event.preventDefault();
          lazy.openLinkExternally(oauthSupportLink.href);
        }
        break;
      }
    }
  }

  /**
   * Update the available authentication options based on the account type.
   */
  #updateAuthenticationOptions() {
    const selectedAccountType = this.#getSelectedAccountType();
    const isGraphSelected = selectedAccountType == "graph";

    if (this.#selectedAccountType == "ews") {
      this.#rememberEwsAuthenticationMethod();
    }

    this.#authenticationOptions.selectOption.hidden = isGraphSelected;
    this.#authenticationOptions.normalPassword.hidden = isGraphSelected;
    this.#authenticationOptions.ntlm.hidden = isGraphSelected;

    if (isGraphSelected) {
      this.#authenticationSelect.value = Ci.nsMsgAuthMethod.OAuth2;
    } else if (this.#selectedAccountType != "ews") {
      this.#authenticationSelect.value = this.#ewsAuthenticationMethod;
    }

    this.#selectedAccountType = selectedAccountType;
    this.#updateOauthOptions();
    this.#updateExistingConnectionState();
    this.#updateUnsupportedOAuthBanner();
    this.#checkFormValidity();
  }

  /**
   * Whether an existing sign-in is currently picked from the dropdown (as
   * opposed to "Enter a username").
   *
   * @returns {boolean}
   */
  #isUsingExistingConnection() {
    return (
      !this.#existingConnectionRow.hidden &&
      Boolean(this.#existingConnectionSelect.value)
    );
  }

  /**
   * Show the "reuse existing sign-in" dropdown whenever there is at least one
   * reusable sign-in, and hide the username / authentication / custom-OAuth
   * fields while one is picked (they're then fully determined).
   */
  #updateExistingConnectionState() {
    const showDropdown = this.#existingConnectionCount > 0;
    this.#existingConnectionRow.hidden = !showDropdown;
    if (!showDropdown && this.#existingConnectionSelect.value) {
      this.#existingConnectionSelect.value = "";
    }
    this.#manualAuthFields.hidden = this.#isUsingExistingConnection();
    this.#checkFormValidity();
  }

  /**
   * React to a change in the "reuse existing sign-in" dropdown.
   */
  #onExistingConnectionSelected() {
    const username = this.#existingConnectionSelect.value;
    if (username) {
      // Keep the (hidden) username field in sync for captureState/validation.
      this.#usernameInput.value = username;
      // Reusing an existing token implies the default OAuth configuration.
      this.#defaultOauthCheckbox.checked = true;
    }
    this.#updateExistingConnectionState();
    this.#updateOauthOptions();
    this.#checkFormValidity();
  }

  /**
   * Populate the "reuse existing sign-in" dropdown with the usernames that
   * already hold an OAuth token for the provider of the configured service URL.
   */
  async #populateExistingConnections() {
    this.#existingConnectionCount = 0;
    // Keep only the placeholder option, drop any previously added entries.
    for (const option of [...this.#existingConnectionSelect.children]) {
      if (option.id !== "exchangeTypeExistingConnectionNone") {
        option.remove();
      }
    }
    this.#existingConnectionSelect.value = "";

    const issuer = this.#getOAuthDetails()?.issuer;
    if (!issuer) {
      this.#updateExistingConnectionState();
      return;
    }

    let usernames = [];
    try {
      const logins = await Services.logins.searchLoginsAsync({
        origin: `oauth://${issuer}`,
      });
      usernames = [
        ...new Set(logins.map(login => login.username).filter(Boolean)),
      ].sort((a, b) => a.localeCompare(b));
    } catch (error) {
      console.error("Failed to read existing OAuth sign-ins:", error);
    }

    const options = usernames.map(username => {
      const option = document.createElement("option");
      option.value = username;
      option.textContent = username;
      return option;
    });
    if (options.length) {
      this.#existingConnectionSelect.append(...options);
    }

    this.#existingConnectionCount = usernames.length;

    // Default to reusing a sign-in (so the username/auth fields start hidden):
    // prefer one matching the username already in the config, otherwise the
    // first. The user can still switch to "Enter a username".
    if (usernames.length) {
      const configured = this.#currentConfig.incoming.username;
      const preselect = usernames.includes(configured)
        ? configured
        : usernames[0];
      this.#existingConnectionSelect.value = preselect;
      this.#usernameInput.value = preselect;
    }

    this.#updateExistingConnectionState();
  }

  /**
   * Remember the selected EWS authentication method while switching away from
   * EWS or changing the authentication method.
   */
  #rememberEwsAuthenticationMethod() {
    this.#ewsAuthenticationMethod = String(
      InputSanitizer.enum(
        this.#authenticationSelect.value,
        EXCHANGE_AUTH_METHODS,
        UNSELECTED_AUTH_METHOD
      )
    );
  }

  /**
   * Update the visibility of the OAuth defaults and custom options.
   */
  #updateOauthOptions() {
    const isOAuth2Selected =
      this.#authenticationSelect.value == Ci.nsMsgAuthMethod.OAuth2;
    const customOptionsHidden =
      !isOAuth2Selected || this.#defaultOauthCheckbox.checked;

    this.#oauthOptions.hidden = !isOAuth2Selected;
    this.#authenticationSelect.select.ariaExpanded = isOAuth2Selected;
    this.#oauthCustomOptions.hidden = customOptionsHidden;
    this.#defaultOauthCheckbox.setAriaExpanded(!customOptionsHidden);

    for (const input of this.#oauthCustomOptions.querySelectorAll("input")) {
      if (input.required || input.dataset.wasRequired) {
        input.required = !customOptionsHidden;
        input.dataset.wasRequired = true;
      }
    }
  }

  /**
   * Look up OAuth provider details for the configured Exchange service URL.
   *
   * @returns {object|undefined} The OAuth provider details, or undefined when the URL
   *   has no known OAuth provider.
   */
  #getOAuthDetails() {
    const hostname = URL.parse(
      this.#currentConfig.incoming.exchangeURL
    )?.hostname;
    return hostname && OAuth2Providers.getHostnameDetails(hostname, "exchange");
  }

  /**
   * Show the OAuth unsupported-service URL warning when appropriate.
   */
  #updateUnsupportedOAuthBanner() {
    this.#unsupportedOAuthBanner.hidden = !(
      this.#authenticationSelect.value == Ci.nsMsgAuthMethod.OAuth2 &&
      !this.#getOAuthDetails()
    );
  }

  /**
   * Dispatches an event whenever the form validity changes.
   */
  #checkFormValidity() {
    const completed =
      this.#isUsingExistingConnection() ||
      (Boolean(this.#authenticationSelect.value) && this.#form.checkValidity());
    this.dispatchEvent(
      new CustomEvent("config-updated", {
        bubbles: true,
        detail: { completed },
      })
    );
  }

  /**
   * The selected Exchange account type.
   *
   * @returns {string} The selected account type.
   */
  #getSelectedAccountType() {
    return (
      Array.from(this.#accountTypeCards).find(card => card.checked)?.value ||
      this.#accountTypeCards[0]?.value
    );
  }

  /**
   * Recommend an account type based on the format of a URL
   *
   * @param {string} serviceURL The URL to analyze for recommendation
   * @returns {string} Protocol type recommendation
   */
  #getRecommendedAccountType(serviceURL) {
    const url = URL.parse(serviceURL);

    if (url?.origin === GRAPH_URL_ORIGIN) {
      return EXCHANGE_TYPE_FROM_CONFIG.graph;
    }
    return EXCHANGE_TYPE_FROM_CONFIG.ews;
  }

  /**
   * The Exchange account type recommended by an account configuration.
   *
   * @param {AccountConfig} configData - An account configuration object.
   * @param {string} recommendedType - The recommended account type.
   * @returns {string} The selected account type.
   */
  #getAccountTypeFromConfig(configData, recommendedType) {
    const incomingType = EXCHANGE_TYPE_FROM_CONFIG[configData.incoming.type];
    if (incomingType) {
      return incomingType;
    }
    return recommendedType;
  }

  /**
   * Sets the state of the Exchange type subview.
   *
   * @param {AccountConfig} configData - An account configuration object.
   */
  setState(configData) {
    this.#currentConfig = configData;

    const serviceURL = configData.incoming.exchangeURL;

    const recommendedType = this.#getRecommendedAccountType(serviceURL);

    for (const card of this.#accountTypeCards) {
      const isRecommended = card.value === recommendedType;
      card.classList.toggle("recommended", isRecommended);
      card.querySelector(".recommended-description").hidden = !isRecommended;
    }

    const incomingType = this.#getAccountTypeFromConfig(
      configData,
      recommendedType
    );
    const selectedCard = Array.from(this.#accountTypeCards).find(
      card => card.value == incomingType
    );
    selectedCard.checked = true;

    const authenticationMethod = String(
      InputSanitizer.enum(
        configData.incoming.auth,
        EXCHANGE_AUTH_METHODS,
        UNSELECTED_AUTH_METHOD
      )
    );
    this.#selectedAccountType = "";
    this.#ewsAuthenticationMethod =
      incomingType == "ews" ? authenticationMethod : UNSELECTED_AUTH_METHOD;
    this.#usernameInput.value = configData.incoming.username || "";
    this.#defaultOauthCheckbox.checked =
      !configData.incoming.oauthSettings?.useCustomDetails;
    this.#oauthTenantInput.value =
      configData.incoming.oauthSettings?.tenant || "";
    this.#oauthApplicationInput.value =
      configData.incoming.oauthSettings?.clientId || "";
    this.#authenticationSelect.value =
      incomingType == "graph"
        ? String(Ci.nsMsgAuthMethod.OAuth2)
        : this.#ewsAuthenticationMethod;
    this.#updateAuthenticationOptions();
    this.#populateExistingConnections().catch(console.error);
  }

  /**
   * Get the resulting Exchange account settings.
   *
   * @returns {AccountConfig} The updated account configuration.
   */
  captureState() {
    const config = this.#currentConfig.copy();
    const accountType = this.#getSelectedAccountType();
    const hostname = URL.parse(config.incoming.exchangeURL).hostname;

    config.source = AccountConfig.kSourceUser;
    config.incoming.type = accountType;
    config.incoming.hostname = hostname;
    config.incoming.port = 443;
    config.incoming.socketType = Ci.nsMsgSocketType.SSL;
    config.incoming.oauthSettings = null;

    if (this.#isUsingExistingConnection()) {
      // Reuse an existing account's OAuth sign-in (and token).
      const signInAs = this.#existingConnectionSelect.value;
      // The mailbox this account represents is its email address. For
      // convenience, a service URL of the form `.../v1.0/users/<mailbox>/`
      // (as used by earlier versions of this feature) is also accepted: the
      // mailbox is taken from it and the URL reduced to the bare endpoint,
      // since the Graph client builds `/v1.0/users/<username>/...` itself.
      let mailbox = config.identity.emailAddress;
      const exchangeURL = URL.parse(config.incoming.exchangeURL);
      const mailboxMatch = /\/users\/([^/]+)\/?$/.exec(
        exchangeURL?.pathname ?? ""
      );
      if (mailboxMatch) {
        mailbox = decodeURIComponent(mailboxMatch[1]);
        config.incoming.exchangeURL = `${exchangeURL.origin}/`;
      }
      if (mailbox && mailbox.toLowerCase() !== signInAs.toLowerCase()) {
        // Shared mailbox: the account represents `mailbox`, but authenticates
        // as `signInAs` (which has delegated access).
        config.incoming.username = mailbox;
        config.incoming.oauthUsername = signInAs;
      } else {
        config.incoming.username = signInAs;
        config.incoming.oauthUsername = null;
      }
      config.incoming.auth = Ci.nsMsgAuthMethod.OAuth2;
      return config;
    }
    config.incoming.oauthUsername = null;

    config.incoming.auth = this.#authenticationSelect.value
      ? InputSanitizer.integer(this.#authenticationSelect.value)
      : 0;
    config.incoming.username = this.#usernameInput.value;

    if (
      config.incoming.auth == Ci.nsMsgAuthMethod.OAuth2 &&
      !this.#defaultOauthCheckbox.checked &&
      this.#oauthTenantInput.value &&
      this.#oauthApplicationInput.value
    ) {
      const tenant = this.#oauthTenantInput.value;
      config.incoming.oauthSettings = {
        useCustomDetails: true,
        tenant,
        clientId: this.#oauthApplicationInput.value,
        authorizationEndpoint: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
        tokenEndpoint: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
      };
    }

    return config;
  }
}

customElements.define("email-exchange-type", EmailExchangeType);
