import { AppBlock, lifecycle } from "@slflows/sdk/v1";

const bearerToken: AppBlock = {
  name: "Access Token",
  description: "Exposes OAuth2 tokens as block-level signals",
  category: "OAuth",

  signals: {
    accessToken: {
      name: "Access Token",
      description: "OAuth2 bearer token for authenticated requests",
      sensitive: true,
    },
  },

  async onSync(input) {
    // Sync from app signals
    const appAccessToken = input.app.signals.accessToken;

    if (!appAccessToken) {
      return {
        newStatus: "in_progress",
        customStatusDescription: "Waiting for token from app",
        nextScheduleDelay: 24 * 60 * 60, // Retry in a day.
      };
    }

    return {
      newStatus: "ready",
      signalUpdates: {
        accessToken: appAccessToken,
      },
    };
  },

  async onInternalMessage(input) {
    const message = input.message.body;

    if (message?.type === "oauth2_token_update") {
      // Trigger sync to update signals from app
      await lifecycle.sync();
    }
  },
};

export default bearerToken;
