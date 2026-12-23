# @roomtree/sdk

A typed client for the HTTP API of Roomtree services. It works in browsers and in Node.js. The
types come from the [OpenAPI document](../../docs/api/dashboard.yaml).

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

A call throws only when there is no response, for example without a network connection. Otherwise
it returns `data` or `error`. The [error reference](../../docs/errors.md) explains every
`error.code`.

## In your backend

```ts
const roomtree = createRoomtree({
  baseUrl: 'https://chat.example.com',
  serverKey: process.env.ROOMTREE_SERVER_KEY,
});

await roomtree.DELETE('/v1/users/{userId}', { params: { path: { userId: 'ada' } } });
```

The server key gives full access to every space. Never send it to a browser.

## Changing the API

`src/schema.ts` is generated. After changing a route, run `pnpm generate` in the repository root
and commit the result.
