# Microsoft Edge Add-ons submission kit

Everything to paste into Partner Center for the first submission. Later versions go out with each
release (see [PUBLISHING.md](./PUBLISHING.md)).

## Package

The release zip of the version live in the Chrome Web Store, unchanged:
`noticed-relationships-1.8.0.zip` from the [v1.8.0 release](https://github.com/asknoticed/relationships-extension/releases/tag/v1.8.0).

## Availability

- **Visibility:** Public
- **Markets:** all

## Properties

- **Category:** Productivity
- **Website:** `https://asknoticed.com`
- **Support contact:** `contact@asknoticed.com`
- **Mature content:** no

## Store listing (English)

Name and short description come from the package: `noticed Relationships`, and "Import your own LinkedIn + X
relationships into noticed — privately, in your browser, as yourself."

**Description**

```
noticed is the ai coworker for your network. This extension brings your LinkedIn and X relationships into your noticed account, so noticed knows who you know.

How it works
• Sign in to noticed and add the extension. It connects to your account by itself.
• Stay signed in to LinkedIn in this browser. Your connections start syncing.
• It syncs again about every three days, so your network stays up to date.

What it reads
• LinkedIn: your own connections (name, headline, photo, profile link and the date you connected), who you exchange messages with, when each message was sent and who sent it.
• X, if you are signed in there: the accounts you follow and that follow you, their public profiles, and the same details about your direct messages.

What it never collects
• The text of your messages.
• Your LinkedIn or X password.
• Your browsing on any other site.

Your data goes only to your own noticed account, over an encrypted connection. We don't sell it or use it to train AI models.

You need a noticed account to use this extension. The code is open source: github.com/asknoticed/relationships-extension
```

**Images** (`store-assets/edge/`): `logo-300x300.png`, `promo-small-440x280.png`, `promo-large-1400x560.png`,
`screenshot-1-1280x800.png`, `screenshot-2-1280x800.png`. Rebuild them with `node store-assets/edge/src/render.cjs`.

**Search terms** (7 at most, 21 words in all): `noticed`, `networking`, `professional network`,
`relationship management`, `personal crm`, `contacts sync`, `linkedin connections`

## Privacy

- **Single purpose:** `Imports the signed-in user's own LinkedIn and X relationships (connections, and who they exchange messages with and when) into their own noticed account.`
- **Permission justifications:**
  - `storage`: `Keeps the link to the user's noticed account, the sync settings and the latest import waiting to be handed to noticed, on the user's device.`
  - `alarms`: `Checks every six hours whether a sync is due, so the user's network stays up to date. Each network syncs about every three days.`
  - `cookies`: `Reads the user's own LinkedIn and X session cookies in the browser, to make requests to those same sites as the signed-in user. They are never sent to noticed. Also notices when the user signs in to noticed, so a waiting import can finish.`
  - `*.linkedin.com`: `Reads the user's own connections and message details (who, when, which side; never the text) from LinkedIn.`
  - `*.x.com`, `*.twitter.com`: `Reads the accounts the user follows and is followed by, and message details (who, when, which side; never the text) from X. Nothing is read while the user is signed out of X.`
  - `*.noticed.so`: `Notices when the user signs in to noticed, so a waiting import can finish. The extension makes no requests to noticed itself; the user's own noticed page uploads the import.`
- **Remote code:** No. noticed's page gives the extension JSON settings (which addresses to read, which fields, how slowly). No code is downloaded or run.
- **Data collected:** personally identifiable information (names, profile links, photos); personal communications
  (who, when and which side; not the content). Read each option's wording in the form and tick the ones that match.
- **Privacy policy:** `https://asknoticed.com/privacy#browser-extension`. **Before submitting**, check that section 5
  names X and message details. Until the noticed pull request that corrects it is live, it says the extension
  reads only the connection list, which would contradict this form.

## Notes for certification

Testers can't see anything work without a noticed account, and sign-up may be invite-only. Create a test account
first and put its sign-in here, in Partner Center only, never in this file.

```
1. Sign in at https://asknoticed.com/signin with the test account below.
2. Open https://asknoticed.com/connectors. The page finds the extension and connects it.
3. Sign in to any LinkedIn account in the same browser. The LinkedIn row shows the sync.
The extension has no popup: its toolbar button opens the Connectors page.
Test account: <email and password or code>
```
