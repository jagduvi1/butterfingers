# Butterfingers

A cat walks along your wine shelf and pushes the bottles off. You catch them with a basket.

**Play it: [butterfingers.cellarion.app](https://butterfingers.cellarion.app)**

![The game: a cat on a shelf of bottles, bottles falling, and a basket below](docs/game.png)

It is an add-on for [Cellarion](https://cellarion.app), the wine cellar app. Connect your account, and the bottles on the shelf are your own: their names, their pictures and, if you allow it, what they cost. Nothing happens to the real ones. Without an account you can play with made-up bottles.

It is also an example. The people behind Cellarion made it to show how a website connects to a member's cellar, in one file and without any packages. Take what you need: the licence asks for nothing.

## How the connection works

All of it is in [`server.js`](server.js).

1. **`/connect`** sends the member to Cellarion with the rights the game asks for (OAuth 2 with PKCE).
2. The member says yes there and comes back to **`/callback`** with a code. The server trades it for two keys.
3. The keys go into a cookie in the member's own browser, encrypted. So the server needs no database, and has nothing to lose.
4. **`/api/bottles`** reads the cellar with the key, and passes on only what the game needs.
5. When a key has run out, the server gets new ones and gives them to the browser *before* it uses them. An answer that is lost on its way then does no harm.
6. **`/disconnect`** ends this browser's connection at Cellarion too. A member who connected in two browsers has two connections; removing the add-on in Cellarion's own settings ends them all.
7. The answer has a tag that changes when the cellar does. The browser sends it back, and a cellar that is as it was costs nobody anything (`304`).

## Limits of its own

All players reach Cellarion from this server's one address. Cellarion counts an add-on's calls for each member where it knows the member, and by address where it does not: at sign-in, and for a key it does not know. So the server has limits of its own, or one visitor could use up what all players share:

- an answer to `/callback` is traded for keys once, however often it is sent
- each visitor, and all visitors together, can make it ask Cellarion's sign-in only so often in a quarter of an hour
- keys that Cellarion has refused for good are not tried again
- a cellar is read once at a time for a key, and an answer that is too long is not read to its end

Behind a proxy of your own, set `ADDRESS_HEADER` to the header in which it writes the visitor's address, or every visitor looks like the proxy.

The game asks for `cellar_read`, and for `cellar_details` as an optional right. The details bring the prices. Without them it counts bottles instead of money.

The [developer guide](https://cellarion.app/developers) explains every step, and lists the other rights an add-on can ask for.

## Run it yourself

You need Node.js 22 or later. There is nothing to install.

```bash
node server.js
```

That gives you the game with its made-up bottles on http://localhost:8080. For your own:

1. In Cellarion, open *Add-ons → Build your own* and register an add-on that runs on a server, with the return address `http://localhost:8080/callback` and the two rights above. Mark `cellar_details` as optional.
2. Copy `.env.example` to `.env` and fill in the client id, the secret and a cookie secret.
3. Start it with `node --env-file=.env server.js`.

## The files

| File | What it is |
|---|---|
| `server.js` | The connection to Cellarion, and the files of the game |
| `public/game.js` | The game. `Butterfingers.use(bottles)` takes any list of bottles |
| `public/start.js` | The first page: whose bottles are on the shelf |
| `public/bottles.js` | The made-up bottles |

## Licence

[MIT-0](LICENSE): do what you want with it, and you need not name us.
