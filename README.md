![SynchBoard — real-time collaborative whiteboard](assets/brand/banner.svg)

# SynchBoard

SynchBoard is a real-time collaborative whiteboard and chat application for teams that need to draw, discuss, and manage shared boards in one place. It is my Computer Science final project, built end to end as a public-code project.

**Project type:** academic final project · **Role:** sole engineer · **Source:** public code in this repository · [Live site](https://synchboard.com)

## Preview

<p align="center">
  <img src="assets/preview.png" alt="SynchBoard collaborative whiteboard workspace" width="80%" />
</p>

## Problem and solution

Visual collaboration tools need more than drawing primitives. They need shared state, board access rules, a way to recover from interrupted connections, and interfaces that remain useful across languages and screen sizes. SynchBoard combines a React workspace with a Spring Boot backend so collaborators can create boards, invite teammates, draw together, and keep an activity history.

The canvas includes freehand drawing, shapes, text, lines, recoloring, downloads, and per-user undo/redo. Boards have role-based membership and settings, while workspace chat and drawing changes use WebSocket/STOMP messaging for live synchronization.

## Product highlights

- Real-time canvas and chat updates over WebSocket/STOMP, with reconnection and queued-message handling.
- Drawing tools for freehand strokes, erasing, shapes, lines, text, colors, and image export.
- Board creation, sharing, member roles, invitations, and configurable canvas settings.
- JWT authentication, optional Google OAuth2, email verification, password reset, and server-side message sanitization.
- English and Hebrew RTL interfaces, dark and light themes, and responsive layouts.

<p align="center">
  <img src="assets/screenshots/workspace-en-dark.jpg" alt="SynchBoard English dark workspace" width="46%" />
  <img src="assets/screenshots/workspace-he-light.jpg" alt="SynchBoard Hebrew light workspace" width="46%" />
</p>

## Engineering decisions

The backend keeps HTTP authentication and WebSocket authentication aligned so board permissions apply regardless of transport. Board operations pass through existing access services, and the application uses JWT for signed-in API flows with OAuth2 as an optional login path.

Real-time behavior is designed around recoverable delivery. The frontend optimistically updates the UI, can roll changes back when needed, and reconnects with backoff. ActiveMQ Artemis brokers STOMP traffic while PostgreSQL stores the durable application state.

The monorepo keeps the React/Vite frontend and Spring Boot backend separate while offering root-level commands for common checks. Docker Compose describes the supporting infrastructure and production layout; deeper setup and architecture documents live in [`docs/`](docs/).

## Stack

Java 25, Spring Boot 4.0.6, Spring Security, JPA/Hibernate, Flyway, PostgreSQL, ActiveMQ Artemis, React 19, TypeScript, Vite, SCSS, WebSocket/STOMP, Docker, and Nginx.

## Requirements

- Node.js 20+ and npm 9+ (the repository currently pins Node 24.18.0 through Volta).
- JDK 25 with `JAVA_HOME` set to the JDK.
- Docker and Docker Compose for the local PostgreSQL and ActiveMQ services, or compatible local services configured through the example environment files.

## Quick start

```bash
cp .env.example .env
cp backend/.env.example backend/.env
cp frontend/.env.example frontend/.env
npm run install:all
docker compose up -d postgres activemq
npm run dev:backend
```

In a second terminal:

```bash
npm run dev:frontend
```

Open `http://localhost:5173`. The frontend reads its API and WebSocket endpoints from `frontend/.env`. Configure optional OAuth and email features through the named variables in the example files; do not commit local `.env` files.

## Test and build

```bash
npm run check          # frontend lint, typecheck, and formatting check
npm test               # frontend Vitest and backend JUnit suites
npm run build:frontend
npm run build:backend
```

Useful references: [installation and deployment](docs/INSTALLATION.md), [API documentation](docs/API_DOCUMENTATION.md), [canvas architecture](docs/CANVAS_ARCHITECTURE.md), [WebSocket architecture](docs/WEBSOCKET_ARCHITECTURE.md), and [security notes](docs/SECURITY.md).

## License

Released under the [MIT License](LICENSE).

---

Built by **[Sagi Menahem](https://www.sagimenahem.tech/)** · [LinkedIn](https://www.linkedin.com/in/sagi-menahem/)
