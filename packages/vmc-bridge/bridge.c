/*
 * VMC bridge for VRM.js, as a small program for those without Node: passes a
 * tracker's VMC protocol packets (OSC over UDP, which a web page cannot
 * receive) on to pages over a WebSocket. It forwards the packets as they
 * are and does nothing else. The same thing as bridge.mjs, with the same
 * options. One file, no dependencies beyond the system's sockets.
 *
 *   vmc-bridge [--port 39539] [--ws 39540] [--host 127.0.0.1] [--origin https://example.com] [--quiet]
 *
 * Build: node scripts/build-bridge.mjs (or any C compiler: cc -O2 bridge.c -o vmc-bridge;
 * on Windows add -lws2_32).
 */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
typedef SOCKET sock_t;
typedef int socklen_t_;
#define CLOSE closesocket
#define BAD_SOCKET INVALID_SOCKET
#else
#include <arpa/inet.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <signal.h>
#include <strings.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>
typedef int sock_t;
typedef socklen_t socklen_t_;
#define CLOSE close
#define BAD_SOCKET (-1)
#endif

#define MAX_PAGES 32
#define MAX_ORIGINS 8
#define REQUEST_LIMIT 8192

typedef struct {
  sock_t socket;
  int open;      /* 0: free, 1: reading the HTTP request, 2: a WebSocket */
  int length;    /* bytes of `buffer` in use */
  char buffer[REQUEST_LIMIT];
} Page;

static Page pages[MAX_PAGES];
static const char* origins[MAX_ORIGINS];
static int originCount = 0;
static int quiet = 0;

/* --- SHA-1 and base64, for the WebSocket handshake ------------------------ */

static uint32_t rol(uint32_t value, int bits) { return (value << bits) | (value >> (32 - bits)); }

static void sha1(const uint8_t* data, size_t length, uint8_t out[20]) {
  uint32_t h[5] = {0x67452301u, 0xEFCDAB89u, 0x98BADCFEu, 0x10325476u, 0xC3D2E1F0u};
  uint8_t block[64];
  size_t total = length + 1 + 8;
  size_t padded = (total + 63) / 64 * 64;
  for (size_t offset = 0; offset < padded; offset += 64) {
    for (size_t i = 0; i < 64; i++) {
      size_t at = offset + i;
      if (at < length) block[i] = data[at];
      else if (at == length) block[i] = 0x80;
      else if (at >= padded - 8) block[i] = (uint8_t)(((uint64_t)length * 8) >> (8 * (padded - 1 - at)));
      else block[i] = 0;
    }
    uint32_t w[80];
    for (int i = 0; i < 16; i++) w[i] = ((uint32_t)block[i * 4] << 24) | ((uint32_t)block[i * 4 + 1] << 16) | ((uint32_t)block[i * 4 + 2] << 8) | block[i * 4 + 3];
    for (int i = 16; i < 80; i++) w[i] = rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    uint32_t a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
    for (int i = 0; i < 80; i++) {
      uint32_t f, k;
      if (i < 20) { f = (b & c) | (~b & d); k = 0x5A827999u; }
      else if (i < 40) { f = b ^ c ^ d; k = 0x6ED9EBA1u; }
      else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDCu; }
      else { f = b ^ c ^ d; k = 0xCA62C1D6u; }
      uint32_t t = rol(a, 5) + f + e + k + w[i];
      e = d; d = c; c = rol(b, 30); b = a; a = t;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e;
  }
  for (int i = 0; i < 20; i++) out[i] = (uint8_t)(h[i / 4] >> (8 * (3 - i % 4)));
}

static void base64(const uint8_t* data, int length, char* out) {
  static const char table[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  int o = 0;
  for (int i = 0; i < length; i += 3) {
    uint32_t n = (uint32_t)data[i] << 16;
    if (i + 1 < length) n |= (uint32_t)data[i + 1] << 8;
    if (i + 2 < length) n |= data[i + 2];
    out[o++] = table[(n >> 18) & 63];
    out[o++] = table[(n >> 12) & 63];
    out[o++] = i + 1 < length ? table[(n >> 6) & 63] : '=';
    out[o++] = i + 2 < length ? table[n & 63] : '=';
  }
  out[o] = 0;
}

/* --- Pages ---------------------------------------------------------------- */

static int pageCount(void) {
  int count = 0;
  for (int i = 0; i < MAX_PAGES; i++) count += pages[i].open == 2;
  return count;
}

static void drop(Page* page) {
  int was = page->open;
  CLOSE(page->socket);
  page->open = 0;
  page->length = 0;
  if (was == 2 && !quiet) printf("page gone; %d now\n", pageCount());
}

/* Sends all of it or gives the page up: a frame cut short would garble everything after it. */
static int sendAll(Page* page, const char* data, int length) {
  while (length > 0) {
    int sent = (int)send(page->socket, data, length, 0);
    if (sent <= 0) return 0;
    data += sent;
    length -= sent;
  }
  return 1;
}

/* The value of an HTTP header in the request, or NULL. Ends the value in place. */
static char* header(char* request, const char* name) {
  size_t length = strlen(name);
  for (char* line = strstr(request, "\r\n"); line; line = strstr(line, "\r\n")) {
    line += 2;
#ifdef _WIN32
    if (_strnicmp(line, name, length) != 0 || line[length] != ':') continue;
#else
    if (strncasecmp(line, name, length) != 0 || line[length] != ':') continue;
#endif
    char* value = line + length + 1;
    while (*value == ' ') value++;
    return value;
  }
  return NULL;
}

static void copyValue(const char* value, char* out, size_t size) {
  size_t i = 0;
  while (value && value[i] && value[i] != '\r' && value[i] != '\n' && i + 1 < size) {
    out[i] = value[i];
    i++;
  }
  while (i > 0 && out[i - 1] == ' ') i--;
  out[i] = 0;
}

static void handshake(Page* page) {
  char key[128], origin[512];
  copyValue(header(page->buffer, "Sec-WebSocket-Key"), key, sizeof key);
  copyValue(header(page->buffer, "Origin"), origin, sizeof origin);
  if (!key[0]) {
    static const char plain[] = "HTTP/1.1 426 Upgrade Required\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nThis is the VRM.js VMC bridge: connect with a WebSocket.\n";
    sendAll(page, plain, (int)sizeof plain - 1);
    drop(page);
    return;
  }
  int allowed = originCount == 0;
  for (int i = 0; i < originCount; i++) allowed |= strcmp(origins[i], origin) == 0;
  if (!allowed) {
    static const char refused[] = "HTTP/1.1 403 Forbidden\r\n\r\n";
    sendAll(page, refused, (int)sizeof refused - 1);
    if (!quiet) printf("refused a page of %s\n", origin[0] ? origin : "an unknown site");
    drop(page);
    return;
  }
  char joined[256];
  uint8_t digest[20];
  char accept[32];
  snprintf(joined, sizeof joined, "%s258EAFA5-E914-47DA-95CA-C5AB0DC85B11", key);
  sha1((const uint8_t*)joined, strlen(joined), digest);
  base64(digest, 20, accept);
  char response[256];
  int length = snprintf(response, sizeof response, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", accept);
  if (!sendAll(page, response, length)) {
    drop(page);
    return;
  }
  page->open = 2;
  page->length = 0;
  if (!quiet) {
    if (origin[0]) printf("page connected (%s); %d now\n", origin, pageCount());
    else printf("page connected; %d now\n", pageCount());
  }
}

/* Pages have nothing to say to the bridge. Their frames are read only to answer a ping or a close. */
static void readFrames(Page* page) {
  uint8_t* b = (uint8_t*)page->buffer;
  while (page->open == 2 && page->length >= 2) {
    int opcode = b[0] & 15;
    int masked = b[1] & 128;
    int length = b[1] & 127;
    if (length > 125) { drop(page); return; } /* nothing a page sends here is that long */
    int size = 2 + (masked ? 4 : 0) + length;
    if (page->length < size) return;
    if (opcode == 8) {
      static const char bye[] = {(char)0x88, 0};
      sendAll(page, bye, 2);
      drop(page);
      return;
    }
    if (opcode == 9) {
      char pong[2 + 125];
      pong[0] = (char)0x8a;
      pong[1] = (char)length;
      for (int i = 0; i < length; i++) pong[2 + i] = (char)(b[size - length + i] ^ (masked ? b[2 + (i & 3)] : 0));
      if (!sendAll(page, pong, 2 + length)) { drop(page); return; }
    }
    memmove(b, b + size, (size_t)(page->length - size));
    page->length -= size;
  }
}

static void readPage(Page* page) {
  int room = REQUEST_LIMIT - 1 - page->length;
  int got = room > 0 ? (int)recv(page->socket, page->buffer + page->length, room, 0) : 0;
  if (got <= 0) { drop(page); return; }
  page->length += got;
  if (page->open == 1) {
    page->buffer[page->length] = 0;
    if (strstr(page->buffer, "\r\n\r\n")) handshake(page);
  } else {
    readFrames(page);
  }
}

/* --- Main ----------------------------------------------------------------- */

static int portOption(const char* name, const char* value) {
  char* end;
  long port = strtol(value, &end, 10);
  if (*end || port < 0 || port > 65535) {
    fprintf(stderr, "--%s takes a port number\n", name);
    exit(2);
  }
  return (int)port;
}

static void fail(const char* what, int port) {
#ifdef _WIN32
  int inUse = WSAGetLastError() == WSAEADDRINUSE;
#else
  int inUse = 0;
  perror(what);
#endif
  if (inUse) fprintf(stderr, "Port %d (%s) is in use: is the bridge running already, or another VMC receiver?\n", port, what);
  else fprintf(stderr, "%s: could not listen on port %d\n", what, port);
  exit(1);
}

int main(int argc, char** argv) {
  int udpPort = 39539, wsPort = 39540;
  const char* host = "127.0.0.1";
  for (int i = 1; i < argc; i++) {
    const char* next = i + 1 < argc ? argv[i + 1] : NULL;
    if (!strcmp(argv[i], "--help") || !strcmp(argv[i], "-h")) {
      printf("vmc-bridge [--port 39539] [--ws 39540] [--host 127.0.0.1] [--origin <site>] [--quiet]\nPasses VMC protocol packets (UDP) on to web pages (WebSocket).\n");
      return 0;
    } else if (!strcmp(argv[i], "--quiet")) quiet = 1;
    else if (!strcmp(argv[i], "--port") && next) udpPort = portOption("port", argv[++i]);
    else if (!strcmp(argv[i], "--ws") && next) wsPort = portOption("ws", argv[++i]);
    else if (!strcmp(argv[i], "--host") && next) host = argv[++i];
    else if (!strcmp(argv[i], "--origin") && next && originCount < MAX_ORIGINS) origins[originCount++] = argv[++i];
  }
#ifdef _WIN32
  WSADATA wsa;
  if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) return 1;
#else
  signal(SIGPIPE, SIG_IGN);
#endif

  struct sockaddr_in address;
  memset(&address, 0, sizeof address);
  address.sin_family = AF_INET;
  if (inet_pton(AF_INET, host, &address.sin_addr) != 1) {
    fprintf(stderr, "--host takes an IPv4 address\n");
    return 2;
  }
  int yes = 1;

  sock_t udp = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
  address.sin_port = htons((uint16_t)udpPort);
  if (udp == BAD_SOCKET || bind(udp, (struct sockaddr*)&address, sizeof address) != 0) fail("UDP", udpPort);
  /* Room for a tracker's burst while the pages are being served. */
  int room = 1 << 20;
  setsockopt(udp, SOL_SOCKET, SO_RCVBUF, (const char*)&room, sizeof room);
  socklen_t_ size = sizeof address;
  getsockname(udp, (struct sockaddr*)&address, &size);
  udpPort = ntohs(address.sin_port);

  sock_t listener = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
#ifndef _WIN32
  setsockopt(listener, SOL_SOCKET, SO_REUSEADDR, (const char*)&yes, sizeof yes);
#endif
  address.sin_port = htons((uint16_t)wsPort);
  if (listener == BAD_SOCKET || bind(listener, (struct sockaddr*)&address, sizeof address) != 0 || listen(listener, 8) != 0) fail("WebSocket", wsPort);
  size = sizeof address;
  getsockname(listener, (struct sockaddr*)&address, &size);
  wsPort = ntohs(address.sin_port);

  printf("VMC bridge: udp %s:%d -> ws://%s:%d\n", host, udpPort, host, wsPort);
  if (!quiet) printf("Set your tracker to send VMC protocol to this UDP port. Ctrl+C stops the bridge.\n");

  static char packet[4 + 65536];
  int received = 0;
  for (;;) {
    /* What was printed reaches a pipe or a log now, in whole lines (Windows has no line buffering). */
    fflush(stdout);
    fd_set readable;
    FD_ZERO(&readable);
    FD_SET(udp, &readable);
    FD_SET(listener, &readable);
    sock_t highest = udp > listener ? udp : listener;
    for (int i = 0; i < MAX_PAGES; i++) {
      if (!pages[i].open) continue;
      FD_SET(pages[i].socket, &readable);
      if (pages[i].socket > highest) highest = pages[i].socket;
    }
    if (select((int)highest + 1, &readable, NULL, NULL, NULL) < 0) continue;

    if (FD_ISSET(listener, &readable)) {
      sock_t socket_ = accept(listener, NULL, NULL);
      if (socket_ != BAD_SOCKET) {
        Page* page = NULL;
        for (int i = 0; i < MAX_PAGES && !page; i++) if (!pages[i].open) page = &pages[i];
#ifndef _WIN32
        if (page && socket_ >= FD_SETSIZE) page = NULL;
#endif
        if (!page) {
          CLOSE(socket_);
        } else {
          /* A page that stops reading must not hold the others up: sends give up after a second. */
#ifdef _WIN32
          DWORD timeout = 1000;
#else
          struct timeval timeout = {1, 0};
#endif
          setsockopt(socket_, SOL_SOCKET, SO_SNDTIMEO, (const char*)&timeout, sizeof timeout);
          setsockopt(socket_, IPPROTO_TCP, TCP_NODELAY, (const char*)&yes, sizeof yes);
          page->socket = socket_;
          page->open = 1;
          page->length = 0;
        }
      }
    }
    for (int i = 0; i < MAX_PAGES; i++) {
      if (pages[i].open && FD_ISSET(pages[i].socket, &readable)) readPage(&pages[i]);
    }
    if (FD_ISSET(udp, &readable)) {
      int length = (int)recv(udp, packet + 4, 65535, 0);
      if (length <= 0) continue;
      if (received++ == 0 && !quiet) printf("receiving from the tracker\n");
      /* A binary frame: two bytes of header, or four when the packet is longer than 125 bytes. */
      char* frame;
      int frameLength;
      if (length < 126) {
        frame = packet + 2;
        frame[0] = (char)0x82;
        frame[1] = (char)length;
        frameLength = length + 2;
      } else {
        frame = packet;
        frame[0] = (char)0x82;
        frame[1] = 126;
        frame[2] = (char)(length >> 8);
        frame[3] = (char)(length & 255);
        frameLength = length + 4;
      }
      for (int i = 0; i < MAX_PAGES; i++) {
        if (pages[i].open != 2) continue;
        /* A packet nobody has read yet is worth nothing a moment later: a page that cannot take it now skips it. */
        fd_set writable;
        struct timeval now = {0, 0};
        FD_ZERO(&writable);
        FD_SET(pages[i].socket, &writable);
        if (select((int)pages[i].socket + 1, NULL, &writable, NULL, &now) <= 0) continue;
        if (!sendAll(&pages[i], frame, frameLength)) drop(&pages[i]);
      }
    }
  }
}
