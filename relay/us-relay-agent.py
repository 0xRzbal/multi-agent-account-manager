#!/usr/bin/env python3
"""Multi-Muse US relay exit agent.

Runs inside the Simular Box (Chicago exit). Keeps a pool of idle WSS
connections to the relay server on the Contabo VPS. When the server assigns
a connection, dials the requested target from the box (US exit) and pipes
bytes. First frame is JSON text; after that, binary frames are raw bytes.
"""
import asyncio
import json
import os
import sys

import websockets

RELAY_URL = os.environ.get("RELAY_URL", "wss://relay.rzbal.xyz/usrelay/agent")
AGENT_TOKEN = os.environ.get("AGENT_TOKEN", "")
POOL = int(os.environ.get("POOL", "8"))
DIAL_TIMEOUT = float(os.environ.get("DIAL_TIMEOUT", "15"))

if not AGENT_TOKEN:
    print("AGENT_TOKEN is required", file=sys.stderr)
    sys.exit(1)


async def pipe_ws_to_tcp(ws, writer):
    try:
        async for msg in ws:
            if isinstance(msg, bytes):
                writer.write(msg)
                await writer.drain()
    except Exception:
        pass
    finally:
        try:
            writer.close()
        except Exception:
            pass


async def pipe_tcp_to_ws(reader, ws):
    try:
        while True:
            data = await reader.read(65536)
            if not data:
                break
            await ws.send(data)
    except Exception:
        pass
    finally:
        try:
            await ws.close()
        except Exception:
            pass


async def handle_assigned(ws, first_msg):
    try:
        req = json.loads(first_msg)
        host = str(req["host"])
        port = int(req["port"])
    except Exception:
        await ws.send(json.dumps({"ok": False, "error": "bad connect frame"}))
        return
    try:
        # Dial IPv4 explicitly: the box has no working IPv6 route and
        # open_connection's default resolution can pick AAAA first
        # (Errno 101 Network is unreachable).
        import socket as _socket

        loop = asyncio.get_running_loop()
        infos = await loop.getaddrinfo(host, port, family=_socket.AF_INET)
        if not infos:
            raise OSError("no IPv4 address")
        ip = infos[0][4][0]
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(ip, port), timeout=DIAL_TIMEOUT
        )
    except Exception as e:
        await ws.send(json.dumps({"ok": False, "error": f"dial failed: {e}"}))
        return
    await ws.send(json.dumps({"ok": True}))
    await asyncio.gather(pipe_ws_to_tcp(ws, writer), pipe_tcp_to_ws(reader, ws))


async def worker(idx):
    delay = 1
    while True:
        try:
            async with websockets.connect(
                RELAY_URL,
                additional_headers={"x-relay-token": AGENT_TOKEN},
                ping_interval=25,
                ping_timeout=20,
                max_size=None,
            ) as ws:
                delay = 1
                first = await ws.recv()
                if isinstance(first, bytes):
                    continue
                await handle_assigned(ws, first)
        except Exception as e:
            print(f"worker {idx}: {e}", file=sys.stderr)
            await asyncio.sleep(delay)
            delay = min(delay * 2, 30)


async def main():
    await asyncio.gather(*[worker(i) for i in range(POOL)])


if __name__ == "__main__":
    asyncio.run(main())
