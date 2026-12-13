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


SOCKS_HOST = os.environ.get("SOCKS_HOST", "127.0.0.1")
SOCKS_PORT = int(os.environ.get("SOCKS_PORT", "1080"))


async def dial_target(host, port):
    """Dial host:port. The Simular Box has no direct IP routes; all egress
    goes through a local SOCKS5 proxy (127.0.0.1:1080, remote DNS)."""
    if not SOCKS_HOST:
        return await asyncio.open_connection(host, port)
    reader, writer = await asyncio.open_connection(SOCKS_HOST, SOCKS_PORT)
    # greeting: VER=5, one method: no-auth
    writer.write(b"\x05\x01\x00")
    await writer.drain()
    resp = await reader.readexactly(2)
    if resp != b"\x05\x00":
        raise OSError(f"socks greeting refused: {resp!r}")
    host_b = host.encode()
    if len(host_b) > 255:
        raise OSError("host too long")
    # CONNECT, domain address type (remote DNS), port
    writer.write(b"\x05\x01\x00\x03" + bytes([len(host_b)]) + host_b + port.to_bytes(2, "big"))
    await writer.drain()
    head = await reader.readexactly(4)
    if head[0] != 5 or head[1] != 0:
        raise OSError(f"socks connect failed: rep={head[1] if len(head) > 1 else '?'}")
    atyp = head[3]
    if atyp == 1:
        await reader.readexactly(4 + 2)
    elif atyp == 3:
        ln = (await reader.readexactly(1))[0]
        await reader.readexactly(ln + 2)
    elif atyp == 4:
        await reader.readexactly(16 + 2)
    else:
        raise OSError(f"socks bad atyp {atyp}")
    return reader, writer


async def handle_assigned(ws, first_msg):
    try:
        req = json.loads(first_msg)
        host = str(req["host"])
        port = int(req["port"])
    except Exception:
        await ws.send(json.dumps({"ok": False, "error": "bad connect frame"}))
        return
    try:
        reader, writer = await asyncio.wait_for(
            dial_target(host, port), timeout=DIAL_TIMEOUT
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
