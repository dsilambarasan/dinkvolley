# DinkVolley

DinkVolley is a small Node.js and PostgreSQL app. The browser talks to the Express API; only the server connects to PostgreSQL, so database credentials stay out of the browser.

## Local setup (macOS)

1. Install Node.js and PostgreSQL if they are not installed:

   ```sh
   brew install node postgresql@16
   ```

2. Start PostgreSQL and create the local database:

   ```sh
   brew services start postgresql@16
   createdb pickleball
   ```

   Homebrew's local PostgreSQL setup uses your macOS account by default. If your PostgreSQL setup requires a password or a different user, change `DATABASE_URL` in the next step accordingly.

3. Configure the app and create its tables:

   ```sh
   cp .env.example .env
   npm install
   npm run db:setup
   ```

   The default `.env.example` URL uses the local macOS account and the `pickleball` database. Keep `.env` private; it is excluded from version control.

4. Start the app:

   ```sh
   npm run dev
   ```

5. Open [http://127.0.0.1:3000](http://127.0.0.1:3000). Stop the app with **Ctrl+C**. PostgreSQL can keep running in the background.

Each tournament match has its own live scoreboard: click a match on Home, or its **Scoreboard** button on the Tournaments screen. Club members keep score; anyone else who can see the tournament watches. Data is stored in PostgreSQL.

## Tournaments

Press **Finalize draw** to see the bracket graph before play, then **Start tournament** when it begins.

Open **Tournaments** in the sidebar to create a single-elimination or round-robin tournament. Add at least two teams (up to 32); each team can include up to two player names. Finalizing the draw generates a seeded bracket (including automatic byes) or a full round-robin schedule based on the entered teams. Before any match result is recorded, use **Add or remove teams** to reopen it and rebuild its rounds. Select a winner for each active match, then choose **Add next round** once that round is complete. Round-robin results include a wins/played standings table; tournament drafts, teams, rounds, and results are stored in PostgreSQL.

### Tournament and league formats

Pick the format when you create a tournament; the draw, scoring screens and standings follow it.

| Format | How it runs | Options |
| --- | --- | --- |
| Single elimination | Seeded knockout bracket with byes. | none |
| Round robin | Everyone plays everyone; most wins tops the table. | playoffs: none / top 2 / 4 / 8 |
| Skill-grouped round robin | Teams are split into skill groups (average DUPR, else seed order); each group plays its own round robin. | groups (2-8), playoffs |
| Mixed doubles round robin | Add players as a man or woman (equal numbers). Partners rotate each round so everyone partners everyone once; ranked per person. | none |
| Team league | Teams of 4-8 players; each round is a match night of fixtures, each fixture several games. Fixture win = 2 points, tie = 1. | games per fixture (1-5), playoffs |
| Ladder league | Ranked list, no schedule. Challenge someone 1-3 places above: a win takes their place (those between drop one), a loss drops you one place. Organizers end the season. | challenge range (1-5) |
| Skills draw | No teams. Before each session, the players who came are grouped by DUPR into brackets of four (three games each, partners rotate); leftover 3 play singles, 2 play one singles game. Organizers end the series. | none |

Playoffs: when the last league round is complete, **Add next round** seeds the best teams (1 plays the lowest seed, and so on) and then each following round from the winners. The source description of these formats gives no exact scoring or tie-break rules, so the numbers above are defaults; ties in a table go to wins (or fixture points), then game difference, then point difference. King of the Court is its own section in the sidebar.


## Accounts and clubs

Register at `/register`, log in at `/login`. Each account belongs to one or more clubs; players, scoreboard, saved games and tournaments are private to a club. A club is optional: users without one can follow public tournaments nearby. The **first** club created takes over any data saved before accounts existed, so create yours before sharing the app.

Tournaments are private to their club unless a member turns on **Show to people nearby** (Tournaments screen) and sets the venue location. Home then lists them to users without a club within 50 miles.

**Invite** creates a link that works for 7 days. Anyone holding it can join the club. **Turn off all links** cancels them.

There is no password reset or email verification yet.

### Google sign-in

1. In [Google Cloud Console](https://console.cloud.google.com/apis/credentials), create an OAuth client ID of type **Web application** (configure the consent screen if asked).
2. Add the authorized redirect URI `<APP_URL>/auth/google/callback`, for example `http://127.0.0.1:3000/auth/google/callback`.
3. Put `APP_URL`, `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env` and restart.

Open the app at exactly the `APP_URL` address.

### Phone app

DinkVolley can be added to a phone's home screen. This needs it hosted over HTTPS: set `APP_URL` to the public address and `HOST=0.0.0.0` if your host requires it. Behind a reverse proxy, login attempt limits are shared by all visitors unless Express `trust proxy` is configured.

## Regular games and profiles

Club members start games from **Home** with **+ New game**, singles or doubles, no tournament needed. A finished game can be saved to your own profile (click your initials), up to 15 games.

## Roles

- **Admin** (per club; the club's creator is the first): manages every tournament of the club, member roles, removing members, and player profiles (**Members** screen).
- **Organizer** (per tournament; its creator, plus any members they add): manages that tournament, its teams, players and scores. Cannot edit player profiles.
- **Members** can view tournaments, start their own, and play regular games. Players do not need an account.

## DUPR

Each tournament player can have an optional DUPR rating (2.000 to 8.000), typed in by an organizer. It is not verified. Connecting real DUPR accounts needs DUPR partner API access, which DUPR grants on request.

## Joining a club

Any registered user can search for a club by name on **Home** and ask to join. A club admin approves or declines under **Members**. Invite links still join immediately.

## King of the Court

A club admin creates a poll with a play date and voting end time, for all members or advanced players only. After voting ends the admin adds courts, assigns players (voters or anyone else in the club), and enters each result. Players on a court choose partners before playing (the admin can too). **Next round** moves winners up a court and losers down, and partners are chosen again. Scores and extra rounds are optional: the admin can press **Completed** at any point after assigning courts. Players then choose the court they finished on (admins can do it for anyone), which saves at once and adds them to the **Priority list**, and when courts are next assigned, courts are created and filled automatically: priority players first, then everyone who voted in. The admin fills any empty spots and can change anyone; each dropdown offers only players not already on a court. Admins mark advanced players on the same screen.

## Super admin

A super admin can do anything a club admin can in every club, and has a **Super admin** screen: all accounts with the clubs they belong to (edit name, email, password, memberships), and renaming or deleting clubs and tournaments. The first one must be granted from the computer running DinkVolley; after that, any super admin can grant or remove it for other accounts on the **Super admin** screen (you cannot remove your own):

```sh
npm run super-admin -- person@example.com
npm run super-admin -- person@example.com --remove
```

## Donations

Set `DONATE_URL` in `.env` to your donation page (for example a PayPal.Me, Buy Me a Coffee or Stripe Payment Link address starting with `https://`) and restart. A **Donate** button then appears at the top of the app and opens that page. DinkVolley does not process or record payments.

## Forgot password

The login page has **Forgot your password?**. The person enters their email and is sent a one-time link (valid for 1 hour) to choose a new password. The link is stored only as a hash, it can be used once, and using it signs the person out everywhere. The reply is the same whether or not the email has an account, and a suspended account gets no email. Emails are sent from `support@dinkvolley.com` through that mailbox's SMTP settings in `.env`:

```
SMTP_HOST=smtp.hostinger.com
SMTP_PORT=465
SMTP_USER=support@dinkvolley.com
SMTP_PASS=the mailbox password
MAIL_FROM=DinkVolley <support@dinkvolley.com>
```

Without `SMTP_HOST` nothing is sent. On a local copy (an `http://` `APP_URL`) the email text, including the link, is printed in the server console instead.
