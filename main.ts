import {
  defineApp,
  kv,
  lifecycle,
  http,
  blocks as blocksService,
  messaging,
  AppInput,
  AppLifecycleCallbackOutput,
  AppOnHTTPRequestInput,
} from "@slflows/sdk/v1";
import { blocks } from "./blocks/index";

// Key value store keys
const KV_KEYS = {
  REFRESH_TOKEN: "refreshToken",
  CONFIG_CHECKSUM: "configChecksum",
  STATE: "state",
  AUTHORIZATION_CODE: "authorizationCode",
};

// Prompt key
const AUTHORIZATION_PROMPT_KEY = "oauth2AppCreationPrompt";

// Constants
const REFRESH_BUFFER_SECONDS = 300; // Refresh 5 minutes before expiration

export const app = defineApp({
  name: "OAuth2",

  signals: {
    accessToken: {
      name: "Access Token",
      description: "OAuth2 bearer token for authenticated requests",
      sensitive: true,
    },
    expiresAt: {
      name: "Token Expiration",
      description: "Unix timestamp (milliseconds) when token expires",
    },
  },

  installationInstructions: `To set up this OAuth2 app:

1. **Register OAuth2 application with your provider**:
   - Create a new OAuth2 application in your provider's dashboard
   - Set the redirect URI to: <copyable>\`{appEndpointUrl}/callback\`</copyable>
   - Copy the Client ID and Client Secret

2. **Configure the installation**:
   - Enter the Authorization URL (e.g., https://oauth.provider.com/authorize)
   - Enter the Token URL (e.g., https://oauth.provider.com/token)
   - Enter the Client ID from your provider
   - Enter the Client Secret (stored securely)
   - Optionally configure scope
   - Save the configuration

3. **Authorize the application**:
   - Follow the prompt to authorize the application
   - Log in and approve the requested permissions
   - You'll be redirected back and the installation will be ready

4. **Use the credentials**:
   - The installation exposes an access token as a signal
   - Tokens are automatically refreshed using the refresh token
   - Use the Access Token block to expose tokens as block-level signals
   - Reference the Access Token block's signal in your flows for authenticated requests`,

  config: {
    authorizationUrl: {
      name: "Authorization URL",
      description: "OAuth2 authorization endpoint URL",
      type: "string",
      required: true,
    },
    tokenUrl: {
      name: "Token URL",
      description: "OAuth2 token endpoint URL",
      type: "string",
      required: true,
    },
    clientId: {
      name: "Client ID",
      description: "OAuth2 client identifier from your provider",
      type: "string",
      required: true,
    },
    clientSecret: {
      name: "Client Secret",
      description: "OAuth2 client secret from your provider",
      type: "string",
      required: true,
      sensitive: true,
    },
    scope: {
      name: "Scope",
      description:
        "Optional OAuth2 scopes as a space-separated string (e.g., 'read write admin')",
      type: "string",
      required: false,
    },
    additionalAuthParams: {
      name: "Additional Authorization Parameters",
      description:
        "Optional additional parameters as JSON object to include in authorization request",
      type: {},
      required: false,
    },
    additionalTokenParams: {
      name: "Additional Token Parameters",
      description:
        "Optional additional parameters as JSON object to include in token request",
      type: {},
      required: false,
    },
  },

  async onSync(input: AppInput): Promise<AppLifecycleCallbackOutput> {
    try {
      const config = input.app.config;

      // Check if we have an authorization code
      const { value: authCode } = await kv.app.get(KV_KEYS.AUTHORIZATION_CODE);

      if (!authCode) {
        // Check if state already exists (don't regenerate on every sync!)
        let { value: state } = await kv.app.get(KV_KEYS.STATE);

        if (!state) {
          // Generate and store state for CSRF protection (only if not exists)
          state = crypto.randomUUID();
          await kv.app.set({ key: KV_KEYS.STATE, value: state });
        }

        // Build authorization URL
        const authUrl = buildAuthorizationUrl(
          config.authorizationUrl,
          config.clientId,
          input.app.http.url + "/callback",
          state,
          config.scope,
          config.additionalAuthParams,
        );

        const promptDescription = `
To authorize this OAuth2 application:

1. Click the "**Authorize Application**" button below
2. Log in to your account if prompted
3. Review and approve the requested permissions
4. You'll be redirected back automatically once authorization is complete
`;

        const promptExists = AUTHORIZATION_PROMPT_KEY in input.app.prompts;
        if (!promptExists) {
          await lifecycle.prompt.create(
            AUTHORIZATION_PROMPT_KEY,
            promptDescription,
            {
              redirect: {
                url: authUrl,
                method: "GET",
              },
            },
          );
        }

        return {
          newStatus: "in_progress",
          customStatusDescription: "Awaiting user authorization",
        };
      }

      // Delete prompt if it exists (we have auth code now)
      const promptExists = AUTHORIZATION_PROMPT_KEY in input.app.prompts;
      if (promptExists) {
        try {
          await lifecycle.prompt.delete(AUTHORIZATION_PROMPT_KEY);
        } catch (e) {
          console.warn(
            `Failed to delete prompt ${AUTHORIZATION_PROMPT_KEY}: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }

      // Check if token needs refresh
      const currentExpiresAt = input.app.signals.expiresAt as
        | number
        | undefined;
      const { value: refreshToken } = await kv.app.get(KV_KEYS.REFRESH_TOKEN);

      const needsRefresh = await shouldRefreshToken(config, currentExpiresAt);

      if (!needsRefresh) {
        // Token still valid, no update needed
        return { newStatus: "ready" };
      }

      // Generate new token (using refresh token if available, otherwise auth code)
      const newToken = await generateToken(
        config,
        input.app.http.url + "/callback",
        authCode,
        refreshToken,
      );

      // Notify all bearer token blocks about the update
      await notifyBearerTokenBlocks();

      return {
        newStatus: "ready",
        signalUpdates: {
          accessToken: newToken.accessToken,
          expiresAt: newToken.expiresAt,
        },
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      console.error("Failed to sync OAuth2 app: ", errorMessage);

      return {
        newStatus: "failed",
        customStatusDescription: `OAuth2 sync failed: ${errorMessage}`,
      };
    }
  },

  schedules: {
    refreshToken: {
      description: "Refreshes OAuth2 token before it expires",
      customizable: false,
      definition: {
        type: "frequency",
        frequency: {
          interval: 10,
          unit: "minutes",
        },
      },
      async onTrigger(input) {
        try {
          const expiresAt = input.app.signals.expiresAt;

          if (!expiresAt) {
            await lifecycle.sync();
            return;
          }

          const now = Date.now();
          const refreshThreshold = now + REFRESH_BUFFER_SECONDS * 1000;

          if (expiresAt < refreshThreshold) {
            await lifecycle.sync();
          }
        } catch (error) {
          console.error("Error in token refresh schedule: ", error);
        }
      },
    },
  },

  http: {
    async onRequest(input: AppOnHTTPRequestInput): Promise<void> {
      const requestPath = input.request.path;

      try {
        if (requestPath === "/callback") {
          // Handle OAuth2 callback
          await handleOAuthCallback(input);
        } else {
          await http.respond(input.request.requestId, {
            statusCode: 404,
            body: { error: "Endpoint not found" },
          });
        }
      } catch (error) {
        console.error("HTTP request failed: ", error);
        await http.respond(input.request.requestId, {
          statusCode: 500,
          body: {
            error: "Internal server error",
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
    },
  },

  blocks,
});

// Helper Functions

async function shouldRefreshToken(
  config: any,
  currentExpiresAt?: number,
): Promise<boolean> {
  const { value: previousChecksum } = await kv.app.get(KV_KEYS.CONFIG_CHECKSUM);

  // Check if config changed
  const currentChecksum = await generateChecksum(config);
  const configChanged =
    !previousChecksum || currentChecksum !== previousChecksum;

  // Check if token expired or close to expiring
  const now = Date.now();
  const refreshThreshold = now + REFRESH_BUFFER_SECONDS * 1000;
  const needsRefresh = !currentExpiresAt || currentExpiresAt < refreshThreshold;

  // Refresh if config changed or expiring soon
  return configChanged || needsRefresh;
}

async function generateToken(
  config: any,
  redirectUri: string,
  authCode?: string,
  refreshToken?: string,
) {
  try {
    // Build request body
    const body = new URLSearchParams();
    body.append("client_id", config.clientId);
    body.append("client_secret", config.clientSecret);

    if (refreshToken) {
      // Use refresh token flow
      body.append("grant_type", "refresh_token");
      body.append("refresh_token", refreshToken);
    } else if (authCode) {
      // Use authorization code flow
      body.append("grant_type", "authorization_code");
      body.append("code", authCode);
      body.append("redirect_uri", redirectUri);
    } else {
      throw new Error("No authorization code or refresh token available");
    }

    if (config.scope) {
      body.append("scope", config.scope);
    }

    // Add additional token parameters if provided
    if (
      config.additionalTokenParams &&
      typeof config.additionalTokenParams === "object"
    ) {
      for (const [key, value] of Object.entries(config.additionalTokenParams)) {
        body.append(key, String(value));
      }
    }

    // Make token request
    const response = await fetch(config.tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json", // Request JSON response (GitHub and others may default to form-encoded)
      },
      body: body.toString(),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `Token request failed with status ${response.status}: ${errorText}`,
      );
    }

    const tokenResponse = await response.json();

    if (!tokenResponse.access_token) {
      throw new Error("Token response missing access_token field");
    }

    // Calculate expiration time
    const expiresIn = tokenResponse.expires_in
      ? parseInt(tokenResponse.expires_in, 10)
      : 3600; // Default to 1 hour
    const expiresAt = Date.now() + expiresIn * 1000;

    // Store config checksum and optional refresh token
    const configChecksum = await generateChecksum(config);
    const kvUpdates = [{ key: KV_KEYS.CONFIG_CHECKSUM, value: configChecksum }];

    // Store refresh token if provided
    if (tokenResponse.refresh_token) {
      kvUpdates.push({
        key: KV_KEYS.REFRESH_TOKEN,
        value: tokenResponse.refresh_token,
      });
    }

    await kv.app.setMany(kvUpdates);

    return {
      accessToken: tokenResponse.access_token,
      expiresAt,
    };
  } catch (error) {
    console.error(
      "OAuth2 token generation failed: ",
      error instanceof Error ? error.message : String(error),
    );
    throw error;
  }
}

function buildAuthorizationUrl(
  authorizationUrl: string,
  clientId: string,
  redirectUri: string,
  state: string,
  scope?: string,
  additionalParams?: any,
): string {
  const params = new URLSearchParams();
  params.append("response_type", "code");
  params.append("client_id", clientId);
  params.append("redirect_uri", redirectUri);
  params.append("state", state);

  if (scope) {
    params.append("scope", scope);
  }

  // Add additional authorization parameters if provided
  if (additionalParams && typeof additionalParams === "object") {
    for (const [key, value] of Object.entries(additionalParams)) {
      params.append(key, String(value));
    }
  }

  return `${authorizationUrl}?${params.toString()}`;
}

async function handleOAuthCallback(
  input: AppOnHTTPRequestInput,
): Promise<void> {
  try {
    // Get query parameters from the request
    const code = input.request.query.code;
    const state = input.request.query.state;
    const error = input.request.query.error;
    const errorDescription = input.request.query.error_description;

    // Check for OAuth error
    if (error) {
      await http.respond(input.request.requestId, {
        statusCode: 400,
        body: {
          error: "OAuth authorization failed",
          details: errorDescription || error,
        },
      });
      return;
    }

    // Validate required parameters
    if (!code || !state) {
      await http.respond(input.request.requestId, {
        statusCode: 400,
        body: { error: "Missing code or state parameter" },
      });
      return;
    }

    // Verify state (CSRF protection)
    const { value: storedState } = await kv.app.get(KV_KEYS.STATE);
    console.log("OAuth callback - state verification:", {
      receivedState: state,
      storedState: storedState,
      match: state === storedState,
    });

    if (state !== storedState) {
      await http.respond(input.request.requestId, {
        statusCode: 400,
        body: {
          error: "Invalid state parameter (CSRF check failed)",
          received: state,
          expected: storedState,
        },
      });
      return;
    }

    // Store authorization code
    await kv.app.set({ key: KV_KEYS.AUTHORIZATION_CODE, value: code });

    // Trigger sync to exchange code for token
    await lifecycle.sync();

    // Respond with success
    await http.respond(input.request.requestId, {
      statusCode: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
      body: `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>OAuth2 Authorization Successful</title>
  <style>
    body {
      font-family: system-ui, -apple-system, sans-serif;
      display: flex;
      justify-content: center;
      align-items: center;
      height: 100vh;
      margin: 0;
      background: #f5f5f5;
    }
    .container {
      text-align: center;
      padding: 2rem;
      background: white;
      border-radius: 8px;
      box-shadow: 0 2px 8px rgba(0,0,0,0.1);
    }
    h1 { color: #22c55e; margin-bottom: 1rem; }
    p { color: #666; }
  </style>
</head>
<body>
  <div class="container">
    <h1>✅ Authorization Successful</h1>
    <p>You can close this window and return to your application.</p>
  </div>
</body>
</html>
      `,
    });
  } catch (error) {
    console.error("OAuth callback error:", error);
    await http.respond(input.request.requestId, {
      statusCode: 500,
      body: {
        error: "Failed to process OAuth callback",
        message: error instanceof Error ? error.message : String(error),
      },
    });
  }
}

async function generateChecksum(obj: any): Promise<string> {
  const configString = JSON.stringify(obj);
  const buffer = new TextEncoder().encode(configString);
  const hashBuffer = await crypto.subtle.digest("SHA-256", buffer);

  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function notifyBearerTokenBlocks(): Promise<void> {
  try {
    // Find all bearer token blocks
    const blocksList = await blocksService.list({
      typeIds: ["accessToken"],
    });

    if (blocksList.blocks.length === 0) {
      return; // No bearer token blocks to notify
    }

    // Send internal message to all bearer token blocks
    await messaging.sendToBlocks({
      body: { type: "oauth2_token_update" },
      blockIds: blocksList.blocks.map((b) => b.id),
    });
  } catch (error) {
    console.error("Failed to notify bearer token blocks:", error);
  }
}
