import test from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import {
  findUserAccount,
  findUserAddress,
  getValueAtPath,
  updateUserAddress,
  updateUserUsdtBalance,
} from "./user-address.js";

const USER_ID = "6a735003889780fe9987d2fc";
const ADDRESS = "0x2B8Bb137054E14bda050b4B66bd92F67D8cc5Db6";

function fakeDb(document, { matchedCount = 1, onUpdate } = {}) {
  return {
    collection: (name) => {
      assert.equal(name, "users");
      return {
        findOne: async (filter) => {
          assert.ok(filter._id instanceof ObjectId);
          assert.equal(filter._id.toHexString(), USER_ID);
          return document;
        },
        updateOne: async (filter, update) => {
          assert.ok(filter._id instanceof ObjectId);
          assert.equal(filter._id.toHexString(), USER_ID);
          onUpdate?.(update);
          return { matchedCount };
        },
      };
    },
  };
}

test("reads a nested address field from the configured user", async () => {
  const address = await findUserAddress({
    db: fakeDb({ wallet: { address: ADDRESS.toLowerCase() } }),
    userId: USER_ID,
    addressField: "wallet.address",
  });

  assert.equal(address, ADDRESS);
  assert.equal(getValueAtPath({ wallet: { address: ADDRESS } }, "wallet.address"), ADDRESS);
});

test("rejects missing users and invalid addresses", async () => {
  await assert.rejects(
    findUserAddress({ db: fakeDb(null), userId: USER_ID }),
    /Không tìm thấy USER_ID/,
  );
  await assert.rejects(
    findUserAddress({ db: fakeDb({ address: "not-an-address" }), userId: USER_ID }),
    /không chứa địa chỉ ví BSC hợp lệ/,
  );
});

test("reads the current address and balance.usdt for USER_ID", async () => {
  const account = await findUserAccount({
    db: fakeDb({
      address: ADDRESS.toLowerCase(),
      balance: { usdt: 250.75 },
    }),
    userId: USER_ID,
  });

  assert.deepEqual(account, {
    address: ADDRESS,
    usdtBalance: 250.75,
  });
});

test("updates the configured address field for USER_ID", async () => {
  let receivedUpdate;
  const address = await updateUserAddress({
    db: fakeDb(null, { onUpdate: (update) => { receivedUpdate = update; } }),
    userId: USER_ID,
    newAddress: ADDRESS.toLowerCase(),
    addressField: "wallet.address",
  });

  assert.equal(address, ADDRESS);
  assert.deepEqual(receivedUpdate, { $set: { "wallet.address": ADDRESS } });
});

test("rejects invalid updates and missing users", async () => {
  await assert.rejects(
    updateUserAddress({
      db: fakeDb(null),
      userId: USER_ID,
      newAddress: "not-an-address",
    }),
    /không phải địa chỉ ví BSC hợp lệ/,
  );
  await assert.rejects(
    updateUserAddress({
      db: fakeDb(null, { matchedCount: 0 }),
      userId: USER_ID,
      newAddress: ADDRESS,
    }),
    /Không tìm thấy USER_ID/,
  );
});

test("updates balance.usdt for USER_ID", async () => {
  let receivedUpdate;
  const balance = await updateUserUsdtBalance({
    db: fakeDb(null, {
      onUpdate: (update) => {
        receivedUpdate = update;
      },
    }),
    userId: USER_ID,
    newBalance: "100.5",
  });

  assert.equal(balance, 100.5);
  assert.deepEqual(receivedUpdate, { $set: { "balance.usdt": 100.5 } });
});

test("rejects negative and non-numeric USDT balances", async () => {
  await assert.rejects(
    updateUserUsdtBalance({
      db: fakeDb(null),
      userId: USER_ID,
      newBalance: "-1",
    }),
    /phải là số không âm/,
  );
  await assert.rejects(
    updateUserUsdtBalance({
      db: fakeDb(null),
      userId: USER_ID,
      newBalance: "abc",
    }),
    /phải là số không âm/,
  );
});
