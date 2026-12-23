# Google Cloud API key for a server-side API

Use when creating or restricting an API key in Google Cloud for a server-side integration such as YouTube Data API v3.

## Preconditions

- A Google Cloud project is selected and the account has permission to create credentials.
- The target API is enabled in that project (for example YouTube Data API v3).
- The key is server-side only; OAuth consent is not required for public data.

## Steps

1. Open `https://console.cloud.google.com/`, select the project, and confirm it owns the data the key will access.
2. Go to `APIs & Services` > `Library`, search for the API, and click `Enable` if it is not already enabled.
3. Go to `APIs & Services` > `Credentials` > `Create credentials` > `API key`.
4. Enter a distinctive name, for example `Gitrend YouTube API`.
5. Under API restrictions, select the target API. Under application restrictions, use `None` for a server-side key unless you control a fixed egress IP or a browser origin; an HTTP-referrer restriction will not work for server calls.
6. Click `Create`. Copy the key immediately; Google may display it only once.
7. Store it as a server-only environment variable named `YOUTUBE_API_KEY` (or the name the loader expects). For local use, add it to `.env` and confirm `.env` is ignored by git. For hosting, add it in the provider's environment settings. Never use a `NEXT_PUBLIC_` prefix.
8. Restart the server or redeploy. If the page uses ISR/cache, rebuild or force revalidation so an old cached fallback cannot mask the live data.

## Pitfalls

- API restriction limits which APIs the key can call; application restriction limits where it can be used. They are different controls.
- Do not restrict a serverless deployment by IP unless you know its egress addresses.
- If the key is missing, the project is wrong, or the API is not enabled, the integration may silently fall back to static data; verify the live source and the cache state.
- Never paste a key into chat, logs, a commit, or a skill file. Use the environment UI or a local env file, and avoid printing the value. If a flow displays the key once, copy it directly and do not read it back.
