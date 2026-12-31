import { createServer } from "node:http";
import { randomBytes, createHash } from "node:crypto";
import { writeFileSync, renameSync } from "node:fs";

const env = process.env;

const client_id = env.GOOGLE_DRIVE_CLIENT_ID;
const client_secret = env.GOOGLE_DRIVE_CLIENT_SECRET;

const redirect_uri =
  "http://localhost:5000/api/storage/google/callback";

const email = "studymate.cse24@gmail.com";

if (
  !client_id ||
  !client_secret ||
  env.GOOGLE_DRIVE_REDIRECT_URI !== redirect_uri ||
  env.GOOGLE_DRIVE_EMAIL !== email
) {
  throw Error("Check the four GOOGLE_DRIVE_ settings in .env");
}

const random = () =>
  randomBytes(32).toString("base64url");

const state = random();
const verifier = random();

const auth = new URLSearchParams({
  client_id,
  redirect_uri,
  state,

  response_type: "code",

  scope: "https://www.googleapis.com/auth/drive.file",

  access_type: "offline",
  prompt: "consent",
  login_hint: email,

  code_challenge_method: "S256",

  code_challenge: createHash("sha256")
    .update(verifier)
    .digest("base64url"),
});

async function json(url, options) {
  const r = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(30000),
  });

  if (!r.ok) {
    throw Error(
      new URL(url).pathname + " HTTP " + r.status
    );
  }

  return r.json();
}

async function connect(code) {
  const tokens = await json(
    "https://oauth2.googleapis.com/token",
    {
      method: "POST",

      body: new URLSearchParams({
        client_id,
        client_secret,
        code,
        redirect_uri,
        grant_type: "authorization_code",
        code_verifier: verifier,
      }),
    }
  );

  if (!tokens.refresh_token || !tokens.access_token) {
    throw Error("Missing tokens");
  }

  const drive = (path, body) =>
    json(
      "https://www.googleapis.com/drive/v3/" + path,
      {
        headers: {
          Authorization:
            "Bearer " + tokens.access_token,

          "Content-Type": "application/json",
        },

        method: body ? "POST" : "GET",

        body: JSON.stringify(body),
      }
    );

  const info = await drive(
    "about?fields=user(emailAddress),storageQuota"
  );

  if (info.user?.emailAddress !== email) {
    throw Error("Wrong Google account");
  }

  const mimeType = "application/vnd.google-apps.folder";

  const q =
    "trashed=false and mimeType='" +
    mimeType +
    "' and 'root' in parents and " +
    "appProperties has { key='studyRoot' and value='v1' }";

  const result = await drive(
    "files?" +
      new URLSearchParams({
        q,
        fields: "nextPageToken,files(id,shared,ownedByMe)",
      })
  );

  if (
    result.nextPageToken ||
    result.files.length > 1
  ) {
    throw Error("Check duplicate folders");
  }

  const folder =
    result.files[0] ??
    (await drive(
      "files?fields=id,shared,ownedByMe",
      {
        name: "StudyMate Materials",
        mimeType,

        appProperties: {
          studyRoot: "v1",
        },
      }
    ));

  if (
    !folder.id ||
    !folder.ownedByMe ||
    folder.shared !== false
  ) {
    throw Error(
      "Check folder ownership and sharing"
    );
  }

  const temp = ".env.drive-" + random();

  writeFileSync(
    temp,
    JSON.stringify({
      refreshToken: tokens.refresh_token,
      folderId: folder.id,
      email,
    }),
    {
      mode: 0o600,
      flag: "wx",
    }
  );

  renameSync(temp, ".env.drive.json");

  console.log("Drive connected:", email);

  console.log(
    "Private folder ready. Saved .env.drive.json"
  );
}

const server = createServer(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Type", "text/plain");

  const url = new URL(req.url, redirect_uri);

  if (
    req.method !== "GET" ||
    req.headers.host !== "localhost:5000" ||
    url.pathname !== new URL(redirect_uri).pathname ||
    url.searchParams.get("state") !== state ||
    used
  ) {
    return res.writeHead(400).end("Invalid callback");
  }

  used = true;

  clearTimeout(timer);
  server.close();

  try {
    const code = url.searchParams.get("code");

    if (!code) {
      throw Error("Consent cancelled");
    }

    await connect(code);

    res.end(
      "StudyMate Drive connected. Close this tab."
    );
  } catch (e) {
    console.error(e.message);

    process.exitCode = 1;

    res.writeHead(400).end(
      "Setup failed. Check terminal."
    );
  }
});

let used = false;

const timer = setTimeout(() => {
  server.close();
  console.error("Expired. Run again.");
}, 300000);

server.listen(5000, "127.0.0.1", () => {
  console.log(
    "https://accounts.google.com/o/oauth2/v2/auth?" +
      auth
  );
});