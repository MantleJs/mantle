import { Redis } from "ioredis";
import {
  mantle,
  GeneralError,
  RepositoryService,
  VectorRepositoryService,
  type HookFunction,
  type HttpRouterLike,
  type Logger,
  type MantleApplication,
} from "@mantlejs/mantle";
import { express } from "@mantlejs/express";
import { knex } from "@mantlejs/knex";
import { auth, authenticate, sanitizeUser } from "@mantlejs/auth";
import { localStrategy, hashPassword } from "@mantlejs/auth-local";
import { googleStrategy } from "@mantlejs/auth-google";
import { githubStrategy } from "@mantlejs/auth-github";
import { appleStrategy } from "@mantlejs/auth-apple";
import { microsoftStrategy } from "@mantlejs/auth-microsoft";
import { linkedinStrategy } from "@mantlejs/auth-linkedin";
import { redisRefreshTokenStore, redisStateStore } from "@mantlejs/auth-redis";
import { socketio } from "@mantlejs/socketio";
import { sync, redisAdapter } from "@mantlejs/sync";
import { upload, handleUpload, type UploadEngine } from "@mantlejs/storage";
import { config as loadConfig } from "@mantlejs/config";
import { validate } from "@mantlejs/schema";
import { logRequest, logError } from "@mantlejs/logger";
import { openapi } from "@mantlejs/openapi";
import { mcp } from "@mantlejs/mcp";
import { codeMode } from "@mantlejs/mcp-code";
import { embed } from "@mantlejs/embeddings";
import { UserRepository } from "./repositories/user-repository.js";
import { ArticleRepository, ArticleVectorRepository } from "./repositories/article-repository.js";
import { ActivityLogRepository } from "./repositories/activity-log-repository.js";
import { CommentRepository } from "./repositories/comment-repository.js";
import { AttachmentRepository } from "./repositories/attachment-repository.js";
import type { User } from "./entities/user.js";
import type { Article } from "./entities/article.js";
import type { Comment } from "./entities/comment.js";
import type { Attachment } from "./entities/attachment.js";
import { sanitizeAuthResult } from "./hooks/sanitize-auth-result.js";
import { attachActor } from "./hooks/attach-actor.js";
import { mapUploadToAttachment } from "./hooks/map-upload-to-attachment.js";
import { ArticlesService } from "./services/articles-service.js";
import { createEmbedder } from "./embedder.js";
import { createStorageAdapter } from "./storage-adapter.js";
import { userCreateSchema, articleCreateSchema, commentCreateSchema } from "./schemas.js";

export interface AppConfig {
  /** Knex "pg" connection string. @default process.env.DATABASE_URL */
  databaseUrl?: string;
  jwtSecret?: string;
  /** When set (or `process.env.REDIS_URL` is), refresh tokens and OAuth state share this
   * store across instances instead of the in-memory default. */
  redisUrl?: string;
  /** Pre-built logger (e.g. from `createProductionLogger()`). Omit in tests — `logRequest`/
   * `logError` no-op gracefully without one. */
  logger?: Logger;
}

export function createApp(config: AppConfig = {}): MantleApplication {
  const databaseUrl =
    config.databaseUrl ?? process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/knowledge_base";
  const jwtSecret = config.jwtSecret ?? process.env.JWT_SECRET ?? "dev-secret-change-me";
  const redisUrl = config.redisUrl ?? process.env.REDIS_URL;
  const redis = redisUrl ? new Redis(redisUrl) : undefined;

  // openapi()/mcp() must configure after the HTTP transport but before any app.use() —
  // openapi() walks every registered service, including "authentication" (registered by
  // auth()'s own configure() call below).
  const app = mantle()
    // Only ever puts a single top-level "app" key into settings — @mantlejs/config flattens
    // every top-level config key onto app.set(), which would collide with plugin-owned
    // setting keys (e.g. "knex", "auth", "logger") if this file used those names.
    .configure(loadConfig())
    .configure(express(undefined, { cors: true }))
    .configure(openapi({ docsPath: "/docs", info: { title: "Mantle KB", version: "0.1.0" } }))
    .configure(
      mcp({
        transport: "http",
        events: true,
        services: {
          articles: ["find", "get", "create", "update"],
          search: ["similar"],
          comments: ["find", "get"],
          activity: ["find", "get"],
        },
      }),
    )
    // The same expose map in MCP layered mode: three tools (list_services, describe_service, call)
    // instead of nine, so tools/list stays small however many services are exposed. Same schemas,
    // same runner, same hooks as /mcp — the agent just loads a service's schemas when it needs them.
    .configure(
      mcp({
        transport: "http",
        path: "/mcp-layered",
        mode: "layered",
        services: {
          articles: ["find", "get", "create", "update"],
          search: ["similar"],
          comments: ["find", "get"],
          activity: ["find", "get"],
        },
      }),
    )
    // The same services in MCP code mode (@mantlejs/mcp-code), read-only, on a second endpoint:
    // the agent gets search_api + execute and writes one script against a typed `mantle` API
    // instead of chaining tool calls. Every call inside the script still runs each service's
    // full hook pipeline (requireUser on activity, logging, …), exactly like the tools above.
    .configure(
      mcp({
        transport: "http",
        path: "/mcp-code",
        codeMode: codeMode(),
        services: {
          articles: ["find", "get"],
          search: ["similar"],
          comments: ["find", "get"],
          activity: ["find", "get"],
        },
      }),
    )
    .configure(knex({ client: "pg", connection: databaseUrl }))
    .configure(
      auth({
        secret: jwtSecret,
        ...(redis ? { refreshTokenStore: redisRefreshTokenStore(redis) } : {}),
      }),
    )
    .configure(localStrategy())
    // socket.io attaches its own request listener ahead of Express's middleware, so the
    // express({ cors: true }) above never runs for the /socket.io/* handshake — without this,
    // the web dev server (a different origin/port) can't open a socket at all, so realtime
    // updates (new comments, article edits) never arrive until the next full refetch.
    .configure(socketio({ cors: true }))
    .configure(upload({ storage: createStorageAdapter() }));

  if (config.logger) {
    app.set("logger", config.logger);
  }

  // Fans local socket.io broadcasts out across instances. Single-instance dev works fine
  // without it — socketio() alone covers realtime within one process.
  if (redisUrl) {
    app.configure(sync({ adapter: redisAdapter({ url: redisUrl }) }));
  }

  app.on("connection", (connection: unknown) => {
    app.channel("everyone").join(connection as Record<string, unknown>);
  });

  const requireUser = authenticate("jwt", { entity: "users" });
  // Register the SAME instance in before/after/error — it self-times via the context object.
  const requestLogger = logRequest();
  const errorLogger = logError();

  // The built-in "authentication" service (registered by auth()) returns the raw user
  // row in AuthResult.user on login — sanitize it here too, not just on "users".
  app.service("authentication").hooks({
    before: { all: [requestLogger] },
    after: { all: [requestLogger, sanitizeAuthResult()] },
    error: { all: [requestLogger, errorLogger] },
  });

  app.use("users", new RepositoryService<User>(new UserRepository(app)), {
    methods: ["find", "get", "create", "update", "patch", "remove"],
  });
  app.service("users").hooks({
    before: {
      all: [requestLogger],
      create: [validate(userCreateSchema), hashPassword()],
      find: [requireUser],
      get: [requireUser],
      update: [requireUser],
      patch: [requireUser],
      remove: [requireUser],
    },
    after: { all: [requestLogger, sanitizeUser()] },
    error: { all: [requestLogger, errorLogger] },
  });

  const webUrl = process.env.WEB_URL ?? "http://localhost:4200";
  configureOAuthStrategies(app, redis, webUrl);

  const embedder = createEmbedder();
  const articlesVectorRepo = new ArticleVectorRepository(app);
  // @mantlejs/embeddings' auto-embed-on-write hook — the cross-adapter write-consistency
  // pattern's reference implementation (see CLAUDE.md / root README). Registered on
  // create/update/patch, never find/get/remove: there's no freshly-written article to embed there.
  // Cast to the untyped `HookFunction` every other hook on this service already uses —
  // `app.service("articles")` isn't parameterized by `Article` (same as every other service
  // registration in this file), but `embed<Article>`'s `field` callback needs the real entity
  // shape, so the narrower type is inferred here and widened once, at the boundary.
  const embedArticle = embed<Article>({
    vectors: articlesVectorRepo,
    provider: embedder,
    field: (article) => `${article.title}\n${article.body}`,
  }) as HookFunction;

  app.use(
    "articles",
    new ArticlesService(new ArticleRepository(app), new ActivityLogRepository(app)),
    { methods: ["find", "get", "create", "update", "patch", "remove"] },
  );
  app.service("articles").hooks({
    before: {
      all: [requestLogger],
      create: [requireUser, validate(articleCreateSchema), attachActor("authorId")],
      update: [requireUser],
      patch: [requireUser],
      remove: [requireUser],
    },
    after: {
      all: [requestLogger],
      create: [embedArticle],
      update: [embedArticle],
      patch: [embedArticle],
    },
    error: { all: [requestLogger, errorLogger] },
  });

  // Read-oriented: same table as "articles", exposing only the vector-search custom method.
  app.use("search", new VectorRepositoryService<Article>(articlesVectorRepo, { topK: { default: 10, max: 50 } }), {
    methods: ["similar"],
  });
  app.service("search").hooks({
    before: { all: [requestLogger] },
    after: { all: [requestLogger] },
    error: { all: [requestLogger, errorLogger] },
  });

  app.use("comments", new RepositoryService<Comment>(new CommentRepository(app)), {
    methods: ["find", "get", "create", "update", "patch", "remove"],
  });
  app.service("comments").hooks({
    before: {
      all: [requestLogger],
      create: [requireUser, validate(commentCreateSchema), attachActor("authorId")],
      update: [requireUser],
      patch: [requireUser],
      remove: [requireUser],
    },
    after: { all: [requestLogger] },
    error: { all: [requestLogger, errorLogger] },
  });
  // Realtime: article edits and new comments fan out to every connected client.
  app.service("comments").publish(() => app.channel("everyone"));
  app.service("articles").publish(() => app.channel("everyone"));

  app.use("attachments", new RepositoryService<Attachment>(new AttachmentRepository(app)), {
    methods: ["find", "get", "create", "remove"],
  });
  app.service("attachments").hooks({
    before: {
      all: [requestLogger],
      create: [requireUser, handleUpload("file", { required: true }), mapUploadToAttachment()],
      remove: [requireUser],
    },
    after: { all: [requestLogger] },
    error: { all: [requestLogger, errorLogger] },
  });
  registerAttachmentDownload(app);

  app.use("activity", new RepositoryService(new ActivityLogRepository(app)), {
    methods: ["find", "get"],
  });
  app.service("activity").hooks({
    before: { all: [requireUser, requestLogger] },
    after: { all: [requestLogger] },
    error: { all: [requestLogger, errorLogger] },
  });

  return app;
}

/**
 * Each strategy activates only when its client credentials are present in the environment.
 * `redirectUrl` sends the browser back to the web app with tokens (or an error) in the URL
 * fragment on completion — required here since `/auth/{provider}` is a full-page navigation
 * (an `<a href>`, not `fetch`), so the JSON-body response `@mantlejs/auth-oauth` returns by
 * default would otherwise strand the user on the API's own origin.
 */
function configureOAuthStrategies(app: MantleApplication, redis: Redis | undefined, webUrl: string): void {
  const stateStore = redis ? redisStateStore(redis) : undefined;
  const redirectUrl = `${webUrl}/`;

  if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
    app.configure(
      googleStrategy({
        clientId: process.env.GOOGLE_CLIENT_ID,
        clientSecret: process.env.GOOGLE_CLIENT_SECRET,
        redirectUrl,
        ...(stateStore ? { stateStore } : {}),
      }),
    );
  }

  if (process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET) {
    app.configure(
      githubStrategy({
        clientId: process.env.GITHUB_CLIENT_ID,
        clientSecret: process.env.GITHUB_CLIENT_SECRET,
        redirectUrl,
        ...(stateStore ? { stateStore } : {}),
      }),
    );
  }

  if (process.env.APPLE_CLIENT_ID && process.env.APPLE_TEAM_ID && process.env.APPLE_KEY_ID && process.env.APPLE_PRIVATE_KEY) {
    app.configure(
      appleStrategy({
        clientId: process.env.APPLE_CLIENT_ID,
        teamId: process.env.APPLE_TEAM_ID,
        keyId: process.env.APPLE_KEY_ID,
        privateKey: process.env.APPLE_PRIVATE_KEY,
        redirectUrl,
        ...(stateStore ? { stateStore } : {}),
      }),
    );
  }

  if (process.env.MICROSOFT_CLIENT_ID && process.env.MICROSOFT_CLIENT_SECRET) {
    app.configure(
      microsoftStrategy({
        clientId: process.env.MICROSOFT_CLIENT_ID,
        clientSecret: process.env.MICROSOFT_CLIENT_SECRET,
        tenant: process.env.MICROSOFT_TENANT ?? "common",
        redirectUrl,
        ...(stateStore ? { stateStore } : {}),
      }),
    );
  }

  if (process.env.LINKEDIN_CLIENT_ID && process.env.LINKEDIN_CLIENT_SECRET) {
    app.configure(
      linkedinStrategy({
        clientId: process.env.LINKEDIN_CLIENT_ID,
        clientSecret: process.env.LINKEDIN_CLIENT_SECRET,
        redirectUrl,
        ...(stateStore ? { stateStore } : {}),
      }),
    );
  }
}

/** Response object of a raw route handler: the neutral `HttpResponseLike` contract only covers
 * JSON/redirect, but streaming a file back needs the underlying Express response directly —
 * `@mantlejs/storage` deliberately leaves "how do I serve a download" to application code. */
interface DownloadResponse extends NodeJS.WritableStream {
  setHeader(name: string, value: string): unknown;
  attachment(filename?: string): unknown;
}

/**
 * `@mantlejs/storage` stores files but has no opinion on how they're served back — this wires
 * that up for the example. Cloud adapters (S3/GCS) redirect to a signed URL; disk storage streams
 * the file through this server. Not registered as an "attachments" service method (custom methods
 * dispatch as POST with a JSON body — see CLAUDE.md) since a GET with a binary response is a better
 * fit for a browser download link.
 */
function registerAttachmentDownload(app: MantleApplication): void {
  const router = app.get<HttpRouterLike>("http:router");
  if (!router) return;

  router.get("/attachments/:id/download", async (req, res, next) => {
    try {
      const id = (req as unknown as { params: Record<string, string> }).params.id;
      // Routed through the service (not the repository directly) so this inherits whatever
      // hooks "attachments".get ever grows — auth, logging — instead of silently bypassing them.
      const attachment = await app.service<Attachment>("attachments").get(id, {
        provider: "rest",
        headers: req.headers as Record<string, string>,
      });

      const engine = app.get<UploadEngine>("upload");
      if (!engine) throw new GeneralError("Upload storage is not configured");

      if (engine.storage.getSignedUrl) {
        res.redirect(await engine.storage.getSignedUrl(attachment.key));
        return;
      }

      const stream = await engine.storage.retrieve(attachment.key);
      const download = res as unknown as DownloadResponse;
      download.setHeader("Content-Type", attachment.mimetype);
      download.attachment(attachment.filename);
      stream.pipe(download);
    } catch (err) {
      next(err);
    }
  });
}
