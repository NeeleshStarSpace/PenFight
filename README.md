# Pen Fight (online version)

This folder is the whole game: `public/index.html` is the game and `server.js` lets friends play each other.
There is nothing to install except Node.js (version 18 or newer, from https://nodejs.org).

## 1. Try it on your own computer

1. Open a terminal in this folder.
2. Run: `node server.js`
3. Open http://localhost:3000 in Chrome.
4. To play with a friend on the same Wi-Fi, they open `http://YOUR-COMPUTER-IP:3000` on their phone
   (find your IP with `ipconfig` on Windows or `ifconfig` on Mac/Linux).

In the game press **Play Online**, make an account, press **Make a room**, and tell your friend the 4 letter code.
Your friend makes their own account, presses **Play Online**, types the code and presses **Join**.
The match starts by itself. Whoever made the room runs the physics, so that phone should be the better connection.

## 2. Put it on the internet so every friend can join

Any site that can run a Node.js app works (for example Render, Railway or Fly.io).
The usual steps are the same everywhere:

1. Put this folder in a GitHub repository.
2. Make a new "Web Service" from that repository.
3. Build command: leave empty. Start command: `node server.js`
4. The site gives you a link like `https://pen-fight-xxxx.onrender.com`. Send it to your friends.

Things to know:

* Free plans often **sleep** when nobody plays, so the first load can take a minute.
* Free plans often **delete files on every restart**. The accounts and coins are saved in `data.json`, so they would be lost.
  To keep them, add a "disk" (a permanent folder) on the host and set the environment variable
  `DATA_FILE` to a path on that disk, for example `/data/pen-fight.json`.
* I have not been able to test it on a real hosting site from here, only on a computer, so tell me if a step does not match what you see.

## 3. You are the admin

* The first account made on a new server is the admin. You can also set the environment variable `ADMIN_USER` to your username.
* The admin opens **Menu > Admin** (default PIN `1234`, change `adminPin` in the settings) and can edit every number of the game.
  When you are signed in as admin, Save sends the settings to the server and every friend gets them the next time they log in.
* Accounts and profiles are in `data.json`. Passwords are stored scrambled (scrypt), never as plain text.

## How it works (short)

* The server only keeps accounts, saves each player's coins and pens, makes rooms, and passes messages between the two players.
* The room owner's phone runs the pen physics and sends the table to the friend about 30 times a second.
  The friend's phone sends its flick to the owner. Each phone adds its own coins (5 per round won, -2 per round lost).
* **Points:** each phone reports who won every round. The server gives +1 point to the round winner only when both reports agree
  (online matches between two accounts only). The leaderboard is open to everyone from the menu.
  Points are kept in `data.json` next to the accounts, so use the same disk tip as above to keep them.
  If someone cheats or farms points with two accounts, the admin can edit `data.json` (stop the server first).
* Tournaments, team mode and chat will be added on top of this server in the next stages.
