import { ethers } from "ethers";
import { MongoClient, ObjectId } from "mongodb";

function validateFieldPath(fieldPath) {
  if (!/^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*$/.test(fieldPath)) {
    throw new Error("MONGODB_ADDRESS_FIELD không hợp lệ");
  }
}

export function getValueAtPath(document, fieldPath) {
  return fieldPath.split(".").reduce((value, key) => value?.[key], document);
}

export async function findUserAddress({
  db,
  userId,
  collectionName = "users",
  addressField = "address",
}) {
  if (!ObjectId.isValid(userId) || String(userId).length !== 24) {
    throw new Error("USER_ID phải là MongoDB ObjectId gồm 24 ký tự hex");
  }
  if (!collectionName?.trim()) {
    throw new Error("MONGODB_USER_COLLECTION không được để trống");
  }
  validateFieldPath(addressField);

  const user = await db.collection(collectionName).findOne(
    { _id: new ObjectId(userId) },
    { projection: { [addressField]: 1 } },
  );
  if (!user) {
    throw new Error(`Không tìm thấy USER_ID trong collection ${collectionName}`);
  }

  const rawAddress = getValueAtPath(user, addressField);
  try {
    return ethers.getAddress(String(rawAddress ?? ""));
  } catch {
    throw new Error(`Field ${addressField} không chứa địa chỉ ví BSC hợp lệ`);
  }
}

export async function findUserAccount({
  db,
  userId,
  collectionName = "users",
  addressField = "address",
}) {
  if (!ObjectId.isValid(userId) || String(userId).length !== 24) {
    throw new Error("USER_ID phải là MongoDB ObjectId gồm 24 ký tự hex");
  }
  if (!collectionName?.trim()) {
    throw new Error("MONGODB_USER_COLLECTION không được để trống");
  }
  validateFieldPath(addressField);

  const user = await db.collection(collectionName).findOne(
    { _id: new ObjectId(userId) },
    { projection: { [addressField]: 1, "balance.usdt": 1 } },
  );
  if (!user) {
    throw new Error(`Không tìm thấy USER_ID trong collection ${collectionName}`);
  }

  let address;
  try {
    address = ethers.getAddress(String(getValueAtPath(user, addressField) ?? ""));
  } catch {
    throw new Error(`Field ${addressField} không chứa địa chỉ ví BSC hợp lệ`);
  }

  const rawBalance = getValueAtPath(user, "balance.usdt");
  if (rawBalance === null || rawBalance === undefined) {
    throw new Error("Không tìm thấy field balance.usdt");
  }
  const usdtBalance = Number(rawBalance?.toString?.() ?? rawBalance);
  if (!Number.isFinite(usdtBalance)) {
    throw new Error("Field balance.usdt không chứa số hợp lệ");
  }

  return { address, usdtBalance };
}

export async function updateUserAddress({
  db,
  userId,
  newAddress,
  collectionName = "users",
  addressField = "address",
}) {
  if (!ObjectId.isValid(userId) || String(userId).length !== 24) {
    throw new Error("USER_ID phải là MongoDB ObjectId gồm 24 ký tự hex");
  }
  if (!collectionName?.trim()) {
    throw new Error("MONGODB_USER_COLLECTION không được để trống");
  }
  validateFieldPath(addressField);

  let address;
  try {
    address = ethers.getAddress(String(newAddress ?? "").trim());
  } catch {
    throw new Error("Address mới không phải địa chỉ ví BSC hợp lệ");
  }

  const result = await db.collection(collectionName).updateOne(
    { _id: new ObjectId(userId) },
    { $set: { [addressField]: address } },
  );
  if (result.matchedCount === 0) {
    throw new Error(`Không tìm thấy USER_ID trong collection ${collectionName}`);
  }
  return address;
}

export async function updateUserUsdtBalance({
  db,
  userId,
  newBalance,
  collectionName = "users",
}) {
  if (!ObjectId.isValid(userId) || String(userId).length !== 24) {
    throw new Error("USER_ID phải là MongoDB ObjectId gồm 24 ký tự hex");
  }
  if (!collectionName?.trim()) {
    throw new Error("MONGODB_USER_COLLECTION không được để trống");
  }

  const rawBalance = String(newBalance ?? "").trim();
  if (!/^\d+(?:\.\d+)?$/.test(rawBalance)) {
    throw new Error("Balance USDT phải là số không âm");
  }
  const balance = Number(rawBalance);
  if (!Number.isFinite(balance)) {
    throw new Error("Balance USDT quá lớn");
  }

  const result = await db.collection(collectionName).updateOne(
    { _id: new ObjectId(userId) },
    { $set: { "balance.usdt": balance } },
  );
  if (result.matchedCount === 0) {
    throw new Error(`Không tìm thấy USER_ID trong collection ${collectionName}`);
  }
  return balance;
}

export async function loadUserAddress({
  uri,
  userId,
  collectionName = "users",
  addressField = "address",
}) {
  if (!uri?.trim()) {
    throw new Error("Thiếu biến môi trường: MONGODB_URI");
  }

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  try {
    await client.connect();
    return await findUserAddress({
      db: client.db(),
      userId,
      collectionName,
      addressField,
    });
  } finally {
    await client.close();
  }
}

export async function loadUserAccount({
  uri,
  userId,
  collectionName = "users",
  addressField = "address",
}) {
  if (!uri?.trim()) {
    throw new Error("Thiếu biến môi trường: MONGODB_URI");
  }

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  try {
    await client.connect();
    return await findUserAccount({
      db: client.db(),
      userId,
      collectionName,
      addressField,
    });
  } finally {
    await client.close();
  }
}

export async function saveUserAddress({
  uri,
  userId,
  newAddress,
  collectionName = "users",
  addressField = "address",
}) {
  if (!uri?.trim()) {
    throw new Error("Thiếu biến môi trường: MONGODB_URI");
  }

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  try {
    await client.connect();
    return await updateUserAddress({
      db: client.db(),
      userId,
      newAddress,
      collectionName,
      addressField,
    });
  } finally {
    await client.close();
  }
}

export async function saveUserUsdtBalance({
  uri,
  userId,
  newBalance,
  collectionName = "users",
}) {
  if (!uri?.trim()) {
    throw new Error("Thiếu biến môi trường: MONGODB_URI");
  }

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  try {
    await client.connect();
    return await updateUserUsdtBalance({
      db: client.db(),
      userId,
      newBalance,
      collectionName,
    });
  } finally {
    await client.close();
  }
}
