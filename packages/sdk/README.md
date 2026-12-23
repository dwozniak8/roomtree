# @roomtree/sdk

A typed client for the HTTP API of Roomtree services. It works in browsers and in Node.js. The
types come from the [OpenAPI document](https://github.com/roomtree-dev/roomtree/blob/main/docs/api/dashboard.yaml).

## Install

The package is not on npm yet. Until it is, build it from the repository, with Node.js 24 and
pnpm 10:

```console
git clone https://github.com/roomtree-dev/roomtree.git
cd roomtree
pnpm install
pnpm --filter @roomtree/sdk build
cd packages/sdk
pnpm pack
```

`pnpm pack` writes `roomtree-sdk-0.0.0.tgz` there. Install the archive in your application, for
example with `npm install /path/to/roomtree/packages/sdk/roomtree-sdk-0.0.0.tgz`.

## In your frontend

```ts
import { createRoomtree } from '@roomtree/sdk';

const roomtree = createRoomtree({
  baseUrl: 'https://chat.example.com',
  // Your own function, which gets a token from your backend.
  token: () => getRoomtreeToken(),
});

const { data, error } = await roomtree.GET('/v1/rooms');
if (error) console.error(error.code);
else console.log(data.items);
```

`token` is called before every request. Cache the token and renew it shortly before it expires.

A call returns `data` or `error`. It throws when there is no complete, valid response (for example
without a network connection), or when `token` throws. The
[error reference](https://github.com/roomtree-dev/roomtree/blob/main/docs/errors.md) explains every
`error.code`.

When the response did not come from Roomtree, such as a proxy's, or when it is a redirect, the call
returns the error code `unexpected_response`. A redirect usually means that `baseUrl` is wrong, for
example `http` instead of `https`.

## In your backend

```ts
const roomtree = createRoomtree({
  baseUrl: 'https://chat.example.com',
  serverKey: process.env.ROOMTREE_SERVER_KEY,
});

const { error } = await roomtree.DELETE('/v1/users/{userId}', {
  params: { path: { userId: 'ada' } },
});
if (error) throw new Error(error.code);
```

HTTP errors do not throw, so always check `error`.

The server key gives full access to every space. Never send it to a browser.

## Changing the API

`src/schema.ts` is generated. After changing a route, run `pnpm generate` in the repository root
and commit the result.
