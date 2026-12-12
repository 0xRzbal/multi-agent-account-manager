# Multi-Muse US relay

Built-in US exit for Multi-Muse accounts, using bal's own infrastructure:

- **Entry door:** Contabo VPS `194.163.153.148` (IP geolocates to France, so it
  is *not* the US exit by itself). nginx terminates WSS at
  `wss://cpns.rzbal.xyz/usrelay/...` and proxies to `us-relay-server.mjs` on
  `127.0.0.1:18080`.
- **US exit:** Simular Box `main` (Chicago). `us-relay-agent.py` keeps idle
  WSS connections to the server; assigned connections dial targets from the
  box, so sites see the Chicago exit IP.
- **App client:** Multi-Muse treats `usrelay://cpns.rzbal.xyz/usrelay/client`
  as a dedicated proxy. The local proxy bridge opens a WSS connection per
  CONNECT, authenticates with the client token baked in at build time
  (GitHub Actions secret `US_RELAY_CLIENT_TOKEN`), and pipes bytes.

The server only dials Muse/provider hosts, Google OAuth helpers, and
`ipinfo.io` (exit-IP probe). If the Simular Box is asleep/offline the relay
fails closed with `US exit offline` instead of leaking the phone's IP.

Tokens live only in server/agent environment files and the CI secret — never
in this repo.
