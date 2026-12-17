import { describe, expect, it, vi, beforeEach } from "vitest";
import type { Id, MantleApplication } from "@mantlejs/mantle";
import { BadRequest, Conflict, Forbidden, GeneralError, NotFound, Unavailable } from "@mantlejs/mantle";
import { DynamoDbRepository } from "./dynamodb-repository.js";
import { DYNAMODB_OPERATORS } from "./dynamodbify.js";

// ─── Mock AWS SDK ─────────────────────────────────────────────────────────────

const mockSend = vi.fn();

vi.mock("@aws-sdk/client-dynamodb", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@aws-sdk/client-dynamodb")>();
  return {
    ...actual,
    DynamoDBClient: vi.fn(() => ({ send: mockSend })),
  };
});

vi.mock("@aws-sdk/util-dynamodb", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@aws-sdk/util-dynamodb")>();
  return actual;
});

// ─── Test fixtures ────────────────────────────────────────────────────────────

interface User extends Record<string, unknown> {
  id: string;
  name: string;
  email: string;
}

class UserRepo extends DynamoDbRepository<User> {
  readonly tableName = "users";
  override readonly timestamps = false;
}

class UserRepoWithTimestamps extends DynamoDbRepository<User> {
  readonly tableName = "users";
}

class UserRepoCustomTimestampFields extends DynamoDbRepository<User> {
  readonly tableName = "users";
  override readonly createdAtField = "created_at";
  override readonly updatedAtField = "updated_at";
}

interface Account extends Record<string, unknown> {
  id: string;
  userName: string;
}

class AccountRepoFieldMap extends DynamoDbRepository<Account> {
  readonly tableName = "accounts";
  override readonly timestamps = false;
  override readonly fieldMap = { userName: "user_name" };
}

interface Order extends Record<string, unknown> {
  pk: string;
  sk: string;
  status: string;
}

class OrderRepo extends DynamoDbRepository<Order> {
  readonly tableName = "orders";
  override readonly partitionKey = "pk";
  override readonly sortKey = "sk";
  override readonly timestamps = false;
}

function makeApp(): MantleApplication {
  const client = { send: mockSend };
  return {
    get: vi.fn().mockReturnValue(client),
    set: vi.fn().mockReturnThis(),
  } as unknown as MantleApplication;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("DynamoDbRepository", () => {
  let app: MantleApplication;

  beforeEach(() => {
    vi.clearAllMocks();
    app = makeApp();
  });

  describe("ping", () => {
    it("describes the repository's table", async () => {
      mockSend.mockResolvedValue({ Table: { TableStatus: "ACTIVE" } });
      await expect(new UserRepo(app).ping()).resolves.toBeUndefined();
      const command = mockSend.mock.calls[0]?.[0] as { constructor: { name: string }; input: unknown };
      expect(command.constructor.name).toBe("DescribeTableCommand");
      expect(command.input).toEqual({ TableName: "users" });
    });

    it("maps a missing table to NotFound and missing permission to Forbidden", async () => {
      mockSend.mockRejectedValueOnce(Object.assign(new Error("Table not found"), { name: "ResourceNotFoundException" }));
      await expect(new UserRepo(app).ping()).rejects.toBeInstanceOf(NotFound);
      mockSend.mockRejectedValueOnce(Object.assign(new Error("denied"), { name: "AccessDeniedException" }));
      await expect(new UserRepo(app).ping()).rejects.toBeInstanceOf(Forbidden);
    });
  });

  describe("constructor", () => {
    it("retrieves the DynamoDB client from app", () => {
      const repo = new UserRepo(app);
      expect(app.get).toHaveBeenCalledWith("dynamodb");
      expect(repo).toBeDefined();
    });

    it("defaults partitionKey to 'id'", () => {
      expect(new UserRepo(app).partitionKey).toBe("id");
    });

    it("defaults timestamps to true", () => {
      expect(new UserRepoWithTimestamps(app).timestamps).toBe(true);
    });
  });

  describe("findAll (Scan)", () => {
    it("scans the table and returns items", async () => {
      const rawItem = { id: { S: "1" }, name: { S: "Alice" }, email: { S: "alice@example.com" } };
      mockSend.mockResolvedValue({ Items: [rawItem], Count: 1, ScannedCount: 1 });

      const result = await new UserRepo(app).findAll();
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({ id: "1", name: "Alice", email: "alice@example.com" });
    });

    it("returns empty array when no items", async () => {
      mockSend.mockResolvedValue({ Items: [], Count: 0 });
      const result = await new UserRepo(app).findAll();
      expect(result).toEqual([]);
    });

    it("applies in-memory sort", async () => {
      const raw = [
        { id: { S: "2" }, name: { S: "Bob" }, email: { S: "bob@example.com" } },
        { id: { S: "1" }, name: { S: "Alice" }, email: { S: "alice@example.com" } },
      ];
      mockSend.mockResolvedValue({ Items: raw, Count: 2 });

      const result = await new UserRepo(app).findAll({ sort: { name: "asc" } });
      expect(result[0].name).toBe("Alice");
      expect(result[1].name).toBe("Bob");
    });

    it("paginates using skip", async () => {
      const raw = [
        { id: { S: "1" }, name: { S: "Alice" }, email: { S: "a@a.com" } },
        { id: { S: "2" }, name: { S: "Bob" }, email: { S: "b@b.com" } },
        { id: { S: "3" }, name: { S: "Carol" }, email: { S: "c@c.com" } },
      ];
      mockSend.mockResolvedValue({ Items: raw, Count: 3 });

      const result = await new UserRepo(app).findAll({ skip: 1, limit: 2 });
      expect(result).toHaveLength(2);
      expect(result[0].id).toBe("2");
    });

    it("treats a missing Items field as an empty page", async () => {
      mockSend.mockResolvedValue({});
      const result = await new UserRepo(app).findAll();
      expect(result).toEqual([]);
    });

    it("continues scanning across multiple pages until the limit is reached", async () => {
      mockSend
        .mockResolvedValueOnce({
          Items: [{ id: { S: "1" }, name: { S: "Alice" }, email: { S: "a@a.com" } }],
          LastEvaluatedKey: { id: { S: "1" } },
        })
        .mockResolvedValueOnce({
          Items: [
            { id: { S: "2" }, name: { S: "Bob" }, email: { S: "b@b.com" } },
            { id: { S: "3" }, name: { S: "Carol" }, email: { S: "c@c.com" } },
          ],
        });
      const result = await new UserRepo(app).findAll({ limit: 3 });
      expect(result).toHaveLength(3);
      expect(mockSend).toHaveBeenCalledTimes(2);
      expect(mockSend.mock.calls[1][0].input.ExclusiveStartKey).toEqual({ id: { S: "1" } });
    });

    it("treats an empty where clause as no FilterExpression", async () => {
      mockSend.mockResolvedValue({ Items: [] });
      await new UserRepo(app).findAll({ where: {} });
      const input = mockSend.mock.calls[0][0].input;
      expect(input.FilterExpression).toBeUndefined();
    });

    it("builds a non-empty expression with no name/value aliases for an empty $or (vacuous logical clause)", async () => {
      mockSend.mockResolvedValue({ Items: [] });
      await new UserRepo(app).findAll({ where: { $or: [] } });
      const input = mockSend.mock.calls[0][0].input;
      expect(input.FilterExpression).toBe("()");
      expect(input.ExpressionAttributeNames).toBeUndefined();
      expect(input.ExpressionAttributeValues).toBeUndefined();
    });

    it("uses _startKey as ExclusiveStartKey for cursor pagination", async () => {
      const startKey = { id: { S: "last-page-id" } };
      mockSend.mockResolvedValue({ Items: [], Count: 0 });

      const repo = new UserRepo(app);
      await repo.findAll({ _startKey: startKey });

      const callArgs = mockSend.mock.calls[0][0];
      expect(callArgs.input.ExclusiveStartKey).toEqual(startKey);
    });

    it("exposes lastKey after a paginated scan", async () => {
      const lastKey = { id: { S: "page-end" } };
      const raw = [{ id: { S: "1" }, name: { S: "Alice" }, email: { S: "a@a.com" } }];
      mockSend.mockResolvedValue({ Items: raw, Count: 1, LastEvaluatedKey: lastKey });

      const repo = new UserRepo(app);
      await repo.findAll({ limit: 1 });
      expect(repo.lastKey).toEqual(lastKey);
    });

    it("wraps errors as GeneralError", async () => {
      mockSend.mockRejectedValue(new Error("network error"));
      await expect(new UserRepo(app).findAll()).rejects.toBeInstanceOf(GeneralError);
    });

    it("sends a well-formed FilterExpression for a null filter", async () => {
      mockSend.mockResolvedValue({ Items: [], Count: 0 });

      await new UserRepo(app).findAll({ where: { deletedAt: null } });

      const input = mockSend.mock.calls[0][0].input;
      expect(input.FilterExpression).toMatch(/attribute_not_exists/);
      const referenced = (input.FilterExpression as string).match(/:[A-Za-z0-9_]+/g) ?? [];
      expect(referenced.length).toBeGreaterThan(0);
      for (const alias of referenced) {
        expect(input.ExpressionAttributeValues).toHaveProperty(alias);
      }
    });
  });

  describe("findById", () => {
    it("returns the item when found", async () => {
      const rawItem = { id: { S: "1" }, name: { S: "Alice" }, email: { S: "alice@example.com" } };
      mockSend.mockResolvedValue({ Item: rawItem });

      const result = await new UserRepo(app).findById("1");
      expect(result).toMatchObject({ id: "1", name: "Alice" });
    });

    it("returns null when item not found", async () => {
      mockSend.mockResolvedValue({ Item: undefined });
      const result = await new UserRepo(app).findById("999");
      expect(result).toBeNull();
    });

    it("wraps errors as GeneralError", async () => {
      mockSend.mockRejectedValue(new Error("timeout"));
      await expect(new UserRepo(app).findById("1")).rejects.toBeInstanceOf(GeneralError);
    });
  });

  describe("save", () => {
    it("puts the item and returns it", async () => {
      mockSend.mockResolvedValue({});
      const result = await new UserRepo(app).save({ id: "1", name: "Alice", email: "a@a.com" });
      expect(result).toMatchObject({ id: "1", name: "Alice" });
    });

    it("auto-generates a UUID when no partition key is provided", async () => {
      mockSend.mockResolvedValue({});
      const result = await new UserRepo(app).save({ name: "Alice", email: "a@a.com" } as Partial<User>);
      expect(result).toHaveProperty("id");
      expect(typeof (result as Record<string, unknown>)["id"]).toBe("string");
      expect((result as Record<string, unknown>)["id"]).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
    });

    it("adds createdAt and updatedAt when timestamps is true", async () => {
      mockSend.mockResolvedValue({});
      const result = await new UserRepoWithTimestamps(app).save({ id: "1", name: "Alice", email: "a@a.com" });
      expect(result).toHaveProperty("createdAt");
      expect(result).toHaveProperty("updatedAt");
    });

    it("does not add timestamps when timestamps is false", async () => {
      mockSend.mockResolvedValue({});
      const result = await new UserRepo(app).save({ id: "1", name: "Alice", email: "a@a.com" });
      expect(result).not.toHaveProperty("createdAt");
    });

    it("uses createdAtField/updatedAtField when overridden", async () => {
      mockSend.mockResolvedValue({});
      const result = await new UserRepoCustomTimestampFields(app).save({ id: "1", name: "Alice", email: "a@a.com" });
      expect(result).toHaveProperty("created_at");
      expect(result).toHaveProperty("updated_at");
      expect(result).not.toHaveProperty("createdAt");
      expect(result).not.toHaveProperty("updatedAt");
    });
  });

  describe("saveAll", () => {
    it("batch-writes items and returns them", async () => {
      mockSend.mockResolvedValue({ UnprocessedItems: {} });
      const items = [
        { id: "1", name: "Alice", email: "a@a.com" },
        { id: "2", name: "Bob", email: "b@b.com" },
      ];
      const result = await new UserRepo(app).saveAll(items);
      expect(result).toHaveLength(2);
      expect(result[0]).toMatchObject({ id: "1" });
    });

    it("auto-generates UUIDs for items without a partition key", async () => {
      mockSend.mockResolvedValue({ UnprocessedItems: {} });
      const result = await new UserRepo(app).saveAll([
        { name: "Alice", email: "a@a.com" } as Partial<User>,
        { name: "Bob", email: "b@b.com" } as Partial<User>,
      ]);
      expect((result[0] as Record<string, unknown>)["id"]).toBeTruthy();
      expect((result[1] as Record<string, unknown>)["id"]).toBeTruthy();
      expect((result[0] as Record<string, unknown>)["id"]).not.toBe((result[1] as Record<string, unknown>)["id"]);
    });

    it("stamps all items with the same timestamps", async () => {
      mockSend.mockResolvedValue({ UnprocessedItems: {} });
      const result = await new UserRepoWithTimestamps(app).saveAll([
        { id: "1", name: "Alice", email: "a@a.com" },
        { id: "2", name: "Bob", email: "b@b.com" },
      ]);
      expect(result[0]).toHaveProperty("createdAt");
      expect(result[0]["createdAt"]).toBe(result[1]["createdAt"]);
    });
  });

  describe("withTransaction", () => {
    it("buffers save operations and commits via TransactWriteItems", async () => {
      mockSend.mockResolvedValue({});
      const repo = new UserRepo(app);
      await repo.withTransaction(async (tx) => {
        await tx.save({ id: "1", name: "Alice", email: "a@a.com" });
        await tx.save({ id: "2", name: "Bob", email: "b@b.com" });
      });

      // One TransactWriteItems call
      expect(mockSend).toHaveBeenCalledTimes(1);
      const call = mockSend.mock.calls[0][0];
      expect(call.input.TransactItems).toHaveLength(2);
      expect(call.input.TransactItems[0]).toHaveProperty("Put");
    });

    it("returns the callback result", async () => {
      mockSend.mockResolvedValue({});
      const repo = new UserRepo(app);
      const result = await repo.withTransaction(async (tx) => {
        return tx.save({ id: "1", name: "Alice", email: "a@a.com" });
      });
      expect(result).toMatchObject({ id: "1", name: "Alice" });
    });

    it("throws GeneralError when transaction exceeds 100 items", async () => {
      const repo = new UserRepo(app);
      await expect(
        repo.withTransaction(async (tx) => {
          for (let i = 0; i < 101; i++) {
            await tx.save({ id: String(i), name: `User${i}`, email: `u${i}@x.com` });
          }
        }),
      ).rejects.toBeInstanceOf(GeneralError);
    });

    it("does not call send when no writes are buffered", async () => {
      const repo = new UserRepo(app);
      await repo.withTransaction(async () => {
        // no writes
      });
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe("updateById", () => {
    it("updates and returns the item", async () => {
      const updatedAttrs = {
        id: { S: "1" },
        name: { S: "Alice Updated" },
        email: { S: "alice@example.com" },
      };
      mockSend.mockResolvedValue({ Attributes: updatedAttrs });

      const result = await new UserRepo(app).updateById("1", {
        id: "1",
        name: "Alice Updated",
        email: "alice@example.com",
      });
      expect(result).toMatchObject({ id: "1", name: "Alice Updated" });
    });

    it("throws NotFound when ConditionalCheckFailedException", async () => {
      const err = new Error("Condition failed");
      (err as { name: string }).name = "ConditionalCheckFailedException";
      mockSend.mockRejectedValue(err);

      await expect(
        new UserRepo(app).updateById("999", { id: "999", name: "X", email: "x@x.com" }),
      ).rejects.toBeInstanceOf(NotFound);
    });
  });

  describe("patchById", () => {
    it("partially updates and returns the item", async () => {
      const updatedAttrs = { id: { S: "1" }, name: { S: "Patched" }, email: { S: "a@a.com" } };
      mockSend.mockResolvedValue({ Attributes: updatedAttrs });

      const result = await new UserRepo(app).patchById("1", { name: "Patched" } as Partial<User>);
      expect(result).toMatchObject({ name: "Patched" });
    });

    it("filters out undefined values from patch", async () => {
      const updatedAttrs = { id: { S: "1" }, name: { S: "Alice" }, email: { S: "a@a.com" } };
      mockSend.mockResolvedValue({ Attributes: updatedAttrs });

      // Should not throw — undefined email should be stripped
      await expect(
        new UserRepo(app).patchById("1", { name: "Alice", email: undefined } as unknown as Partial<User>),
      ).resolves.toBeDefined();
    });

    it("throws NotFound when ConditionalCheckFailedException", async () => {
      const err = new Error("Condition failed");
      (err as { name: string }).name = "ConditionalCheckFailedException";
      mockSend.mockRejectedValue(err);

      await expect(new UserRepo(app).patchById("999", { name: "X" } as Partial<User>)).rejects.toBeInstanceOf(NotFound);
    });
  });

  describe("deleteById", () => {
    it("deletes and returns the item", async () => {
      const deletedAttrs = { id: { S: "1" }, name: { S: "Alice" }, email: { S: "a@a.com" } };
      mockSend.mockResolvedValue({ Attributes: deletedAttrs });

      const result = await new UserRepo(app).deleteById("1");
      expect(result).toMatchObject({ id: "1" });
    });

    it("throws NotFound when ConditionalCheckFailedException", async () => {
      const err = new Error("Condition failed");
      (err as { name: string }).name = "ConditionalCheckFailedException";
      mockSend.mockRejectedValue(err);

      await expect(new UserRepo(app).deleteById("999")).rejects.toBeInstanceOf(NotFound);
    });
  });

  describe("count", () => {
    it("returns the total count from Scan SELECT COUNT", async () => {
      mockSend.mockResolvedValue({ Count: 42, ScannedCount: 42 });
      const result = await new UserRepo(app).count();
      expect(result).toBe(42);
    });

    it("returns 0 when Count is undefined", async () => {
      mockSend.mockResolvedValue({});
      const result = await new UserRepo(app).count();
      expect(result).toBe(0);
    });

    it("accumulates count across paginated scans", async () => {
      mockSend
        .mockResolvedValueOnce({ Count: 100, ScannedCount: 100, LastEvaluatedKey: { id: { S: "100" } } })
        .mockResolvedValueOnce({ Count: 42, ScannedCount: 42 });

      const result = await new UserRepo(app).count();
      expect(result).toBe(142);
    });
  });

  describe("wrapError — DynamoDB error mapping", () => {
    async function throwsNamed(name: string) {
      mockSend.mockRejectedValue(Object.assign(new Error("db error"), { name }));
      return new UserRepo(app).findAll();
    }

    it("ResourceNotFoundException → NotFound", async () => {
      await expect(throwsNamed("ResourceNotFoundException")).rejects.toBeInstanceOf(NotFound);
    });

    it("ProvisionedThroughputExceededException → Unavailable", async () => {
      await expect(throwsNamed("ProvisionedThroughputExceededException")).rejects.toBeInstanceOf(Unavailable);
    });

    it("AccessDeniedException → Forbidden", async () => {
      await expect(throwsNamed("AccessDeniedException")).rejects.toBeInstanceOf(Forbidden);
    });

    it("ValidationException → BadRequest", async () => {
      await expect(throwsNamed("ValidationException")).rejects.toBeInstanceOf(BadRequest);
    });

    it("TransactionConflictException → Conflict", async () => {
      await expect(throwsNamed("TransactionConflictException")).rejects.toBeInstanceOf(Conflict);
    });

    it("unknown errors → GeneralError", async () => {
      await expect(throwsNamed("SomeUnknownException")).rejects.toBeInstanceOf(GeneralError);
    });

    it("non-Error throws → GeneralError", async () => {
      mockSend.mockRejectedValue("string error");
      await expect(new UserRepo(app).findAll()).rejects.toBeInstanceOf(GeneralError);
    });
  });

  describe("findPage", () => {
    const item = (id: string, name: string) => ({ id: { S: id }, name: { S: name }, email: { S: `${id}@x.com` } });
    const encodeCursor = (key: Record<string, unknown>) =>
      Buffer.from(JSON.stringify(key), "utf8").toString("base64url");

    it("traverses pages via the returned cursor without overlap and without touching instance state", async () => {
      const repo = new UserRepo(app);
      mockSend.mockResolvedValueOnce({
        Items: [item("1", "Alice"), item("2", "Bob")],
        LastEvaluatedKey: { id: { S: "2" } },
      });

      const page1 = await repo.findPage({ limit: 2 });
      expect(page1.data.map((u) => u.id)).toEqual(["1", "2"]);
      expect(page1.cursor).toBeDefined();
      expect(repo.lastKey).toBeUndefined();
      expect(mockSend.mock.calls[0][0].input).toMatchObject({ Limit: 2 });
      expect(mockSend.mock.calls[0][0].input.ExclusiveStartKey).toBeUndefined();

      mockSend.mockResolvedValueOnce({ Items: [item("3", "Carol")] });
      const page2 = await repo.findPage({ limit: 2, cursor: page1.cursor });
      expect(page2.data.map((u) => u.id)).toEqual(["3"]);
      expect(page2.cursor).toBeUndefined();
      expect(repo.lastKey).toBeUndefined();
      expect(mockSend.mock.calls[1][0].input.ExclusiveStartKey).toEqual({ id: { S: "2" } });
    });

    it("concurrent findPage calls on one instance do not interfere", async () => {
      const repo = new UserRepo(app);
      mockSend.mockImplementation((cmd: { input: { ExclusiveStartKey?: Record<string, unknown> } }) => {
        const start = cmd.input.ExclusiveStartKey;
        return start
          ? Promise.resolve({ Items: [item("B", "FromCursor")] })
          : Promise.resolve({ Items: [item("A", "FromStart")], LastEvaluatedKey: { id: { S: "A" } } });
      });

      const [fromStart, fromCursor] = await Promise.all([
        repo.findPage({ limit: 1 }),
        repo.findPage({ limit: 1, cursor: encodeCursor({ id: { S: "A" } }) }),
      ]);
      expect(fromStart.data[0].id).toBe("A");
      expect(fromStart.cursor).toBe(encodeCursor({ id: { S: "A" } }));
      expect(fromCursor.data[0].id).toBe("B");
      expect(fromCursor.cursor).toBeUndefined();
      expect(repo.lastKey).toBeUndefined();
    });

    it("applies the where clause as a FilterExpression when scanning", async () => {
      mockSend.mockResolvedValue({ Items: [] });
      await new UserRepo(app).findPage({ where: { name: "Alice" } });
      const input = mockSend.mock.calls[0][0].input;
      expect(input.FilterExpression).toBeDefined();
      expect(input.KeyConditionExpression).toBeUndefined();
    });

    it("uses Query when a sort key is defined and the where clause pins the partition key", async () => {
      class CompositePageRepo extends DynamoDbRepository<User> {
        readonly tableName = "events";
        override readonly partitionKey = "pk";
        override readonly sortKey = "sk";
      }
      mockSend.mockResolvedValue({ Items: [] });
      await new CompositePageRepo(app).findPage({ where: { pk: "user#1" } });
      const cmd = mockSend.mock.calls[0][0];
      expect(cmd.constructor.name).toBe("QueryCommand");
      expect(cmd.input.KeyConditionExpression).toBeDefined();
      expect(cmd.input.ExclusiveStartKey).toBeUndefined();
    });

    it("rejects skip with BadRequest", async () => {
      await expect(new UserRepo(app).findPage({ skip: 5 })).rejects.toBeInstanceOf(BadRequest);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it("rejects sort with BadRequest", async () => {
      await expect(new UserRepo(app).findPage({ sort: { name: "asc" } })).rejects.toBeInstanceOf(BadRequest);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it("rejects a malformed cursor with BadRequest before hitting DynamoDB", async () => {
      await expect(new UserRepo(app).findPage({ cursor: "not-base64-json!!" })).rejects.toBeInstanceOf(BadRequest);
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe("describe()", () => {
    class CompositeRepo extends DynamoDbRepository<User> {
      readonly tableName = "events";
      override readonly partitionKey = "pk";
      override readonly sortKey = "sk";
    }

    it("reports the exact operator set assertOperators accepts", () => {
      const caps = new UserRepo(app).describe();
      expect(caps.adapter).toBe("@mantlejs/dynamodb");
      expect(new Set(caps.operators)).toEqual(DYNAMODB_OPERATORS);
      expect(caps.pagination).toBe("both");
      expect(caps.fullTextSearch).toBe(false);
    });

    it("scanning() is false when the where clause pins the partition key on a composite-key table", () => {
      const caps = new CompositeRepo(app).describe();
      expect(caps.scanning?.({ pk: "user#1", createdAt: { $gt: "2024" } })).toBe(false);
    });

    it("scanning() is true when the where clause lacks the partition key", () => {
      const caps = new CompositeRepo(app).describe();
      expect(caps.scanning?.({ createdAt: { $gt: "2024" } })).toBe(true);
    });

    it("scanning() is true without a sort key (Query is never used)", () => {
      const caps = new UserRepo(app).describe();
      expect(caps.scanning?.({ id: "1" })).toBe(true);
    });
  });

  describe("fieldMap", () => {
    it("translates data payload keys to attribute names on save", async () => {
      mockSend.mockResolvedValue({});
      await new AccountRepoFieldMap(app).save({ id: "1", userName: "alice" });
      const input = mockSend.mock.calls[0][0].input as { Item: Record<string, unknown> };
      expect(input.Item).toHaveProperty("user_name");
      expect(input.Item).not.toHaveProperty("userName");
    });

    it("translates attribute names back to entity field names on findById", async () => {
      mockSend.mockResolvedValue({ Item: { id: { S: "1" }, user_name: { S: "alice" } } });
      const result = await new AccountRepoFieldMap(app).findById("1");
      expect(result).toEqual({ id: "1", userName: "alice" });
    });

    it("translates a where clause field name for findAll's FilterExpression", async () => {
      mockSend.mockResolvedValue({ Items: [] });
      await new AccountRepoFieldMap(app).findAll({ where: { userName: "alice" } });
      const input = mockSend.mock.calls[0][0].input as {
        ExpressionAttributeNames: Record<string, string>;
      };
      expect(Object.values(input.ExpressionAttributeNames)).toContain("user_name");
      expect(Object.values(input.ExpressionAttributeNames)).not.toContain("userName");
    });

    it("translates data payload keys in updateById's UpdateExpression", async () => {
      mockSend.mockResolvedValue({ Attributes: { id: { S: "1" }, user_name: { S: "bob" } } });
      await new AccountRepoFieldMap(app).updateById("1", { userName: "bob" });
      const input = mockSend.mock.calls[0][0].input as {
        ExpressionAttributeNames: Record<string, string>;
      };
      expect(Object.values(input.ExpressionAttributeNames)).toContain("user_name");
    });
  });

  describe("composite partition+sort key support", () => {
    it("buildKey marshals a composite {pk, sk} id for findById", async () => {
      mockSend.mockResolvedValue({ Item: { pk: { S: "user#1" }, sk: { S: "profile" }, status: { S: "active" } } });
      await new OrderRepo(app).findById({ pk: "user#1", sk: "profile" } as unknown as Id);
      const key = mockSend.mock.calls[0][0].input.Key;
      expect(key).toEqual({ pk: { S: "user#1" }, sk: { S: "profile" } });
    });

    it("findAll routes to Query when a where clause pins the partition key", async () => {
      mockSend.mockResolvedValue({ Items: [{ pk: { S: "user#1" }, sk: { S: "a" }, status: { S: "x" } }] });
      const result = await new OrderRepo(app).findAll({ where: { pk: "user#1" } });
      expect(mockSend.mock.calls[0][0].constructor.name).toBe("QueryCommand");
      expect(result).toHaveLength(1);
    });

    it("findAll falls back to Scan when the where clause doesn't pin the partition key", async () => {
      mockSend.mockResolvedValue({ Items: [] });
      await new OrderRepo(app).findAll({ where: { status: "active" } });
      expect(mockSend.mock.calls[0][0].constructor.name).toBe("ScanCommand");
    });

    it("queryItems applies sort and skip to Query results", async () => {
      mockSend.mockResolvedValue({
        Items: [
          { pk: { S: "user#1" }, sk: { S: "b" }, status: { S: "y" } },
          { pk: { S: "user#1" }, sk: { S: "a" }, status: { S: "x" } },
        ],
      });
      const result = await new OrderRepo(app).findAll({ where: { pk: "user#1" }, sort: { sk: "asc" }, skip: 1 });
      expect(result).toHaveLength(1);
      expect(result[0].sk).toBe("b");
    });

    it("queryItems treats a missing Items field as an empty result", async () => {
      mockSend.mockResolvedValue({});
      const result = await new OrderRepo(app).findAll({ where: { pk: "user#1" } });
      expect(result).toEqual([]);
    });

    it("patchById filters both the partition key and the sort key out of the update expression", async () => {
      mockSend.mockResolvedValue({ Attributes: { pk: { S: "user#1" }, sk: { S: "profile" }, status: { S: "y" } } });
      await new OrderRepo(app).patchById({ pk: "user#1", sk: "profile" } as unknown as Id, { status: "y" } as Partial<Order>);
      const input = mockSend.mock.calls[0][0].input as { ExpressionAttributeNames: Record<string, string> };
      expect(Object.values(input.ExpressionAttributeNames)).toEqual(["status"]);
    });
  });

  describe("applySort — null-value ordering and ties", () => {
    it("sorts null/undefined field values ahead of defined values", async () => {
      mockSend.mockResolvedValue({
        Items: [
          { id: { S: "1" }, name: { S: "Bob" }, email: { S: "b@b.com" } },
          { id: { S: "2" }, name: { NULL: true }, email: { S: "a@a.com" } },
          { id: { S: "3" }, name: { S: "Carol" }, email: { S: "c@c.com" } },
        ],
      });
      const result = await new UserRepo(app).findAll({ sort: { name: "asc" } });
      expect(result[0].name).toBeNull();
      expect(result.map((u) => u.id)).toEqual(["2", "1", "3"]);
    });

    it("preserves relative order for equal field values (stable tie-break)", async () => {
      mockSend.mockResolvedValue({
        Items: [
          { id: { S: "1" }, name: { S: "Same" }, email: { S: "a@a.com" } },
          { id: { S: "2" }, name: { S: "Same" }, email: { S: "b@b.com" } },
        ],
      });
      const result = await new UserRepo(app).findAll({ sort: { name: "asc" } });
      expect(result.map((u) => u.id)).toEqual(["1", "2"]);
    });

    it("orders a later, alphabetically-earlier value ahead of an already-placed one", async () => {
      mockSend.mockResolvedValue({
        Items: [
          { id: { S: "1" }, name: { S: "Alice" }, email: { S: "a@a.com" } },
          { id: { S: "2" }, name: { S: "Carol" }, email: { S: "c@c.com" } },
          { id: { S: "3" }, name: { S: "Bob" }, email: { S: "b@b.com" } },
        ],
      });
      const result = await new UserRepo(app).findAll({ sort: { name: "asc" } });
      expect(result.map((u) => u.name)).toEqual(["Alice", "Bob", "Carol"]);
    });

    it("leaves an already-ascending pair in place (av > bv comparison)", async () => {
      mockSend.mockResolvedValue({
        Items: [
          { id: { S: "1" }, name: { S: "Alice" }, email: { S: "a@a.com" } },
          { id: { S: "2" }, name: { S: "Bob" }, email: { S: "b@b.com" } },
        ],
      });
      const result = await new UserRepo(app).findAll({ sort: { name: "asc" } });
      expect(result.map((u) => u.name)).toEqual(["Alice", "Bob"]);
    });

    it("negates the comparison for a descending sort", async () => {
      mockSend.mockResolvedValue({
        Items: [
          { id: { S: "1" }, name: { S: "Alice" }, email: { S: "a@a.com" } },
          { id: { S: "2" }, name: { S: "Bob" }, email: { S: "b@b.com" } },
        ],
      });
      const result = await new UserRepo(app).findAll({ sort: { name: "desc" } });
      expect(result.map((u) => u.name)).toEqual(["Bob", "Alice"]);
    });
  });

  describe("scanItems select/projection", () => {
    it("builds a ProjectionExpression when select is provided", async () => {
      mockSend.mockResolvedValue({ Items: [] });
      await new UserRepo(app).findAll({ select: ["name", "email"] });
      const input = mockSend.mock.calls[0][0].input as {
        ProjectionExpression: string;
        ExpressionAttributeNames: Record<string, string>;
      };
      expect(input.ProjectionExpression).toMatch(/#sel_name/);
      expect(input.ExpressionAttributeNames).toMatchObject({ "#sel_name": "name", "#sel_email": "email" });
    });
  });

  describe("findPage — select, errors, and cursor edge cases", () => {
    it("builds a ProjectionExpression when select is provided", async () => {
      mockSend.mockResolvedValue({ Items: [] });
      await new UserRepo(app).findPage({ select: ["name"] });
      const input = mockSend.mock.calls[0][0].input as { ProjectionExpression: string };
      expect(input.ProjectionExpression).toBe("#sel_name");
    });

    it("wraps a driver error", async () => {
      mockSend.mockRejectedValue(new Error("boom"));
      await expect(new UserRepo(app).findPage()).rejects.toBeInstanceOf(GeneralError);
    });

    it("rejects a cursor that decodes to valid JSON but isn't a plain object", async () => {
      const badCursor = Buffer.from(JSON.stringify([1, 2, 3]), "utf8").toString("base64url");
      await expect(new UserRepo(app).findPage({ cursor: badCursor })).rejects.toBeInstanceOf(BadRequest);
    });

    it("treats an empty where clause as no FilterExpression during a scan", async () => {
      mockSend.mockResolvedValue({ Items: [] });
      await new UserRepo(app).findPage({ where: {} });
      const input = mockSend.mock.calls[0][0].input as { FilterExpression?: string };
      expect(input.FilterExpression).toBeUndefined();
    });

    it("builds a non-empty expression with no name/value aliases for an empty $or during a scan", async () => {
      mockSend.mockResolvedValue({ Items: [] });
      await new UserRepo(app).findPage({ where: { $or: [] } });
      const input = mockSend.mock.calls[0][0].input as {
        FilterExpression?: string;
        ExpressionAttributeNames?: unknown;
        ExpressionAttributeValues?: unknown;
      };
      expect(input.FilterExpression).toBe("()");
      expect(input.ExpressionAttributeNames).toBeUndefined();
      expect(input.ExpressionAttributeValues).toBeUndefined();
    });

    it("treats a missing Items field as an empty page", async () => {
      mockSend.mockResolvedValue({});
      const page = await new UserRepo(app).findPage();
      expect(page.data).toEqual([]);
    });
  });

  describe("save — duplicate key", () => {
    it("conditions the put on the key not existing", async () => {
      mockSend.mockResolvedValue({});
      await new UserRepo(app).save({ id: "1", name: "A", email: "a@a.com" });
      const input = mockSend.mock.calls[0]?.[0].input;
      expect(input.ConditionExpression).toBe("attribute_not_exists(#pk)");
      expect(input.ExpressionAttributeNames).toEqual({ "#pk": "id" });
    });

    it("throws Conflict when the item already exists", async () => {
      mockSend.mockRejectedValue(
        Object.assign(new Error("The conditional request failed"), { name: "ConditionalCheckFailedException" }),
      );
      await expect(new UserRepo(app).save({ id: "1", name: "A", email: "a@a.com" })).rejects.toBeInstanceOf(Conflict);
    });
  });

  describe("save — error handling", () => {
    it("wraps a driver error", async () => {
      mockSend.mockRejectedValue(new Error("boom"));
      await expect(new UserRepo(app).save({ id: "1", name: "A", email: "a@a.com" })).rejects.toBeInstanceOf(
        GeneralError,
      );
    });
  });

  describe("saveAll — transaction handling and error handling", () => {
    it("buffers Put operations inside withTransaction instead of calling BatchWriteItem", async () => {
      mockSend.mockResolvedValue({});
      const repo = new UserRepo(app);
      await repo.withTransaction(async (tx) => {
        await tx.saveAll([
          { id: "1", name: "Alice", email: "a@a.com" },
          { id: "2", name: "Bob", email: "b@b.com" },
        ]);
      });
      expect(mockSend).toHaveBeenCalledTimes(1);
      const call = mockSend.mock.calls[0][0];
      expect(call.input.TransactItems).toHaveLength(2);
      expect(call.input.TransactItems[0]).toHaveProperty("Put");
    });

    it("wraps a driver error", async () => {
      mockSend.mockRejectedValue(new Error("boom"));
      await expect(new UserRepo(app).saveAll([{ id: "1", name: "A", email: "a@a.com" }])).rejects.toBeInstanceOf(
        GeneralError,
      );
    });
  });

  describe("updateById — timestamps, no-op update, and transaction handling", () => {
    it("bumps updatedAt (not createdAt) when timestamps is true", async () => {
      mockSend.mockResolvedValue({ Attributes: { id: { S: "1" }, name: { S: "A" }, email: { S: "a@a.com" } } });
      await new UserRepoWithTimestamps(app).updateById("1", { id: "1", name: "A", email: "a@a.com" });
      const input = mockSend.mock.calls[0][0].input as { ExpressionAttributeNames: Record<string, string> };
      expect(Object.values(input.ExpressionAttributeNames)).toContain("updatedAt");
      expect(Object.values(input.ExpressionAttributeNames)).not.toContain("createdAt");
    });

    it("returns the existing item without calling UpdateItem when the patch touches only the key", async () => {
      mockSend.mockResolvedValue({ Item: { id: { S: "1" }, name: { S: "Alice" }, email: { S: "a@a.com" } } });
      const result = await new UserRepo(app).updateById("1", { id: "1" } as Partial<User>);
      expect(result).toMatchObject({ id: "1", name: "Alice" });
      expect(mockSend.mock.calls[0][0].constructor.name).toBe("GetItemCommand");
    });

    it("throws NotFound when the patch touches only the key and no item exists", async () => {
      mockSend.mockResolvedValue({ Item: undefined });
      await expect(new UserRepo(app).updateById("999", { id: "999" } as Partial<User>)).rejects.toBeInstanceOf(
        NotFound,
      );
    });

    it("buffers an Update operation inside withTransaction", async () => {
      mockSend.mockResolvedValue({});
      const repo = new UserRepo(app);
      await repo.withTransaction(async (tx) => {
        await tx.updateById("1", { id: "1", name: "A", email: "a@a.com" });
      });
      const call = mockSend.mock.calls[0][0];
      expect(call.input.TransactItems[0]).toHaveProperty("Update");
    });

    it("extractId pulls the partition value from a composite id for the replacement item", async () => {
      mockSend.mockResolvedValue({ Attributes: { pk: { S: "user#1" }, sk: { S: "profile" }, status: { S: "done" } } });
      await new OrderRepo(app).updateById({ pk: "user#1", sk: "profile" } as unknown as Id, { status: "done" } as Partial<Order>);
      const input = mockSend.mock.calls[0][0].input as { ExpressionAttributeValues: Record<string, unknown> };
      expect(input.ExpressionAttributeValues[":u0"]).toEqual({ S: "done" });
    });

    it("wraps a driver error unrelated to a conditional-check failure", async () => {
      mockSend.mockRejectedValue(new Error("throttled"));
      await expect(
        new UserRepo(app).updateById("1", { id: "1", name: "A", email: "a@a.com" }),
      ).rejects.toBeInstanceOf(GeneralError);
    });
  });

  describe("patchById — no-op patch and transaction handling", () => {
    it("returns the existing item without calling UpdateItem when the patch is empty after filtering undefined", async () => {
      mockSend.mockResolvedValue({ Item: { id: { S: "1" }, name: { S: "Alice" }, email: { S: "a@a.com" } } });
      const result = await new UserRepo(app).patchById("1", { name: undefined } as unknown as Partial<User>);
      expect(result).toMatchObject({ id: "1", name: "Alice" });
      expect(mockSend.mock.calls[0][0].constructor.name).toBe("GetItemCommand");
    });

    it("throws NotFound when the patch is empty and no item exists", async () => {
      mockSend.mockResolvedValue({ Item: undefined });
      await expect(
        new UserRepo(app).patchById("999", { name: undefined } as unknown as Partial<User>),
      ).rejects.toBeInstanceOf(NotFound);
    });

    it("buffers an Update operation inside withTransaction", async () => {
      mockSend.mockResolvedValue({});
      const repo = new UserRepo(app);
      await repo.withTransaction(async (tx) => {
        await tx.patchById("1", { name: "Patched" } as Partial<User>);
      });
      const call = mockSend.mock.calls[0][0];
      expect(call.input.TransactItems[0]).toHaveProperty("Update");
    });

    it("wraps a driver error unrelated to a conditional-check failure", async () => {
      mockSend.mockRejectedValue(new Error("throttled"));
      await expect(new UserRepo(app).patchById("1", { name: "X" } as Partial<User>)).rejects.toBeInstanceOf(
        GeneralError,
      );
    });
  });

  describe("deleteById — transaction handling and missing-Attributes response", () => {
    it("fetches the item first and buffers a Delete inside withTransaction", async () => {
      mockSend.mockResolvedValue({ Item: { id: { S: "1" }, name: { S: "Alice" }, email: { S: "a@a.com" } } });
      const repo = new UserRepo(app);
      const result = await repo.withTransaction(async (tx) => tx.deleteById("1"));
      expect(result).toMatchObject({ id: "1", name: "Alice" });
      const call = mockSend.mock.calls[mockSend.mock.calls.length - 1][0];
      expect(call.input.TransactItems[0]).toHaveProperty("Delete");
    });

    it("throws NotFound inside withTransaction when the item doesn't exist", async () => {
      mockSend.mockResolvedValue({ Item: undefined });
      const repo = new UserRepo(app);
      await expect(repo.withTransaction(async (tx) => tx.deleteById("999"))).rejects.toBeInstanceOf(NotFound);
    });

    it("throws NotFound when DeleteItem succeeds but returns no Attributes", async () => {
      mockSend.mockResolvedValue({});
      await expect(new UserRepo(app).deleteById("1")).rejects.toBeInstanceOf(NotFound);
    });

    it("wraps a driver error unrelated to a conditional-check failure", async () => {
      mockSend.mockRejectedValue(new Error("throttled"));
      await expect(new UserRepo(app).deleteById("1")).rejects.toBeInstanceOf(GeneralError);
    });
  });

  describe("count — where clause and error handling", () => {
    it("applies a where clause as a FilterExpression", async () => {
      mockSend.mockResolvedValue({ Count: 3 });
      await new UserRepo(app).count({ where: { name: "Alice" } });
      const input = mockSend.mock.calls[0][0].input as { FilterExpression?: string };
      expect(input.FilterExpression).toBeDefined();
    });

    it("treats an empty where clause as no FilterExpression", async () => {
      mockSend.mockResolvedValue({ Count: 0 });
      await new UserRepo(app).count({ where: {} });
      const input = mockSend.mock.calls[0][0].input as { FilterExpression?: string };
      expect(input.FilterExpression).toBeUndefined();
    });

    it("builds a non-empty expression with no name/value aliases for an empty $or", async () => {
      mockSend.mockResolvedValue({ Count: 0 });
      await new UserRepo(app).count({ where: { $or: [] } });
      const input = mockSend.mock.calls[0][0].input as {
        FilterExpression?: string;
        ExpressionAttributeNames?: unknown;
        ExpressionAttributeValues?: unknown;
      };
      expect(input.FilterExpression).toBe("()");
      expect(input.ExpressionAttributeNames).toBeUndefined();
      expect(input.ExpressionAttributeValues).toBeUndefined();
    });

    it("wraps a driver error", async () => {
      mockSend.mockRejectedValue(new Error("boom"));
      await expect(new UserRepo(app).count()).rejects.toBeInstanceOf(GeneralError);
    });
  });

  describe("withTransaction — commit failure", () => {
    it("wraps a TransactWriteItems failure", async () => {
      mockSend.mockRejectedValue(new Error("transaction failed"));
      const repo = new UserRepo(app);
      await expect(
        repo.withTransaction(async (tx) => {
          await tx.save({ id: "1", name: "A", email: "a@a.com" });
        }),
      ).rejects.toBeInstanceOf(GeneralError);
    });
  });

  describe("wrapError — additional edge cases", () => {
    it("passes an already-thrown MantleError through unchanged", () => {
      const repo = new UserRepo(app) as unknown as { wrapError(err: unknown): Error };
      const original = new Conflict("already handled");
      expect(repo.wrapError(original)).toBe(original);
    });

    it("falls back to an empty name/code when the thrown value has neither", async () => {
      mockSend.mockRejectedValue({ message: "boom" });
      await expect(new UserRepo(app).findAll()).rejects.toBeInstanceOf(GeneralError);
    });

    it("treats an explicit undefined name as unmapped", async () => {
      mockSend.mockRejectedValue(Object.assign(new Error("db error"), { name: undefined }));
      await expect(new UserRepo(app).findAll()).rejects.toBeInstanceOf(GeneralError);
    });

    it("maps ConditionalCheckFailedException to NotFound even outside a mutation method", async () => {
      mockSend.mockRejectedValue(Object.assign(new Error("db error"), { name: "ConditionalCheckFailedException" }));
      await expect(new UserRepo(app).findAll()).rejects.toBeInstanceOf(NotFound);
    });

    it("isConditionalCheckFailed tolerates a thrown value with neither name nor code", async () => {
      mockSend.mockRejectedValue({ message: "boom" });
      await expect(
        new UserRepo(app).updateById("1", { id: "1", name: "A", email: "a@a.com" }),
      ).rejects.toBeInstanceOf(GeneralError);
    });
  });
});
