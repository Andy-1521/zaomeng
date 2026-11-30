import { createHash, randomBytes, randomUUID } from "crypto";
import { postDiamonds } from "./diamondWallet";
import { diamondPackages } from "@/lib/diamondWallet";
import type { RowDataPacket } from "mysql2/promise";
import { calculateRechargePoints, RECHARGE_PRESET_AMOUNTS, RECHARGE_TOOL_PAGE } from "@/lib/recharge";
import { getMysqlPool } from "./client";

export type RechargeCodeStatus = "unused" | "redeemed" | "voided";

export type RechargeCodeRecord = {
  id: string;
  code: string;
  currency: string;
  amountYuan: number;
  points: number;
  status: RechargeCodeStatus;
  createdBy: string;
  createdByName: string | null;
  redeemedBy: string | null;
  redeemedByName: string | null;
  redeemedByEmail: string | null;
  transactionId: string | null;
  createdAt: string;
  redeemedAt: string | null;
};

type RechargeCodeRow = RowDataPacket & {
  id: string;
  code: string;
  currency: string;
  amount_yuan: number;
  points: number;
  status: RechargeCodeStatus;
  created_by: string;
  created_by_name: string | null;
  redeemed_by: string | null;
  redeemed_by_name: string | null;
  redeemed_by_email: string | null;
  transaction_id: string | null;
  created_at: string;
  redeemed_at: string | null;
};

// The existing unique field is 32 characters. Keep the last four for support.
function storedCode(code: string) {
  const digest = createHash("sha256").update(code).digest("hex").slice(0, 26);
  return "H:" + digest + code.slice(-4);
}

function mapRechargeCode(row: RechargeCodeRow): RechargeCodeRecord {
  return {
    id: row.id,
    code: "•••• " + row.code.slice(-4),
    currency: row.currency,
    amountYuan: Number(row.amount_yuan),
    points: Number(row.points),
    status: row.status,
    createdBy: row.created_by,
    createdByName: row.created_by_name,
    redeemedBy: row.redeemed_by,
    redeemedByName: row.redeemed_by_name,
    redeemedByEmail: row.redeemed_by_email,
    transactionId: row.transaction_id,
    createdAt: row.created_at,
    redeemedAt: row.redeemed_at,
  };
}

export class RechargeCodeManager {
  async createDiamondCodes(amount: number, count: number, createdBy: string) {
    const pack = diamondPackages.find(item => item.amount === amount);
    if (!pack) throw new Error("钻石面额无效");
    return this.createBatch(amount, count, createdBy, pack.vip ? "vip" : "ordinary", 0);
  }

  async createPointCodes(amount: number, count: number, createdBy: string) {
    if (!RECHARGE_PRESET_AMOUNTS.some(yuan => yuan === amount)) throw new Error("积分面额无效");
    return this.createBatch(amount, count, createdBy, "points", calculateRechargePoints(amount));
  }

  private async createBatch(amount: number, count: number, createdBy: string, currency: "vip" | "ordinary" | "points", points: number) {
    if (!Number.isInteger(count) || count < 1 || count > 200) throw new Error("数量无效");
    const prefix = currency === "points" ? "ZP-" : "ZD-";
    const records = Array.from({ length: count }, () => ({
      id: randomUUID(), code: prefix + randomBytes(12).toString("hex").toUpperCase(), currency, amountYuan: amount,
      points, createdBy, status: "unused" as const, createdAt: new Date().toISOString()
    }));
    const pool = await getMysqlPool();
    await pool.query(
      "INSERT INTO recharge_codes (id, code, currency, amount_yuan, points, created_by) VALUES ?",
      [records.map(item => [item.id, storedCode(item.code), currency, amount, points, createdBy])]
    );
    return records;
  }

  async listCodes(limit = 100): Promise<RechargeCodeRecord[]> {
    const pool = await getMysqlPool();
    const [rows] = await pool.query<RechargeCodeRow[]>(
      `SELECT
         rc.*,
         creator.username AS created_by_name,
         redeemer.username AS redeemed_by_name,
         redeemer.email AS redeemed_by_email
       FROM recharge_codes rc
       LEFT JOIN users creator ON creator.id = rc.created_by
       LEFT JOIN users redeemer ON redeemer.id = rc.redeemed_by
       ORDER BY rc.created_at DESC
       LIMIT ?`,
      [limit]
    );

    return rows.map(mapRechargeCode);
  }

  async getCodeById(id: string): Promise<RechargeCodeRecord | null> {
    const pool = await getMysqlPool();
    const [rows] = await pool.query<RechargeCodeRow[]>(
      `SELECT
         rc.*,
         creator.username AS created_by_name,
         redeemer.username AS redeemed_by_name,
         redeemer.email AS redeemed_by_email
       FROM recharge_codes rc
       LEFT JOIN users creator ON creator.id = rc.created_by
       LEFT JOIN users redeemer ON redeemer.id = rc.redeemed_by
       WHERE rc.id = ?
       LIMIT 1`,
      [id]
    );

    return rows[0] ? mapRechargeCode(rows[0]) : null;
  }

  async voidCode(data: { id: string; adminUserId: string }): Promise<RechargeCodeRecord> {
    const pool = await getMysqlPool();

    const [result] = await pool.query(
      `UPDATE recharge_codes
       SET status = 'voided'
       WHERE id = ? AND status = 'unused'`,
      [data.id]
    );

    const affectedRows = Number((result as { affectedRows?: number }).affectedRows || 0);
    if (affectedRows === 0) {
      const existing = await this.getCodeById(data.id);
      if (!existing) {
        throw new Error("兑换码不存在");
      }
      if (existing.status !== "unused") {
        throw new Error(existing.status === "redeemed" ? "已兑换的兑换码不能作废" : "兑换码已作废");
      }
      throw new Error("兑换码作废失败");
    }

    const updated = await this.getCodeById(data.id);
    if (!updated) {
      throw new Error("兑换码作废后读取失败");
    }
    console.log(`[Admin] ${data.adminUserId} 作废兑换码 ${updated.id}`);
    return updated;
  }

  async redeemCode(data: { code: string; userId: string; wallet?: "diamonds" | "points" }): Promise<{ points: number; diamonds: number; remainingPoints: number; transactionId: string }> {
    const pool = await getMysqlPool();
    const connection = await pool.getConnection();

    try {
      await connection.beginTransaction();

      const normalizedCode = data.code.trim().toUpperCase();
      const [codeRows] = await connection.query<(RowDataPacket & { id: string; points: number; amount_yuan: number; currency: string; status: string })[]>(
        `SELECT id, points, amount_yuan, currency, status
         FROM recharge_codes
         WHERE code = ? OR (code = ? AND code NOT LIKE 'H:%')
         FOR UPDATE`,
        [storedCode(normalizedCode), normalizedCode]
      );

      const rechargeCode = codeRows[0];
      if (!rechargeCode) {
        throw new Error("兑换码不存在");
      }

      if (rechargeCode.status !== "unused") {
        throw new Error("兑换码已被使用");
      }

      const wallet = rechargeCode.currency === "points" ? "points" : "diamonds";
      if (data.wallet && data.wallet !== wallet) {
        throw new Error(wallet === "points" ? "请在积分页兑换此码" : "请在钻石页兑换此码");
      }

      const [userRows] = await connection.query<(RowDataPacket & { points: number })[]>(
        `SELECT points FROM users WHERE id = ? AND is_active = TRUE FOR UPDATE`,
        [data.userId]
      );

      const user = userRows[0];
      if (!user) {
        throw new Error("用户不存在或已停用");
      }

      const points = Number(rechargeCode.points);
      const remainingPoints = Number(user.points) + points;
      const transactionId = randomUUID();
      const orderNumber = `REDEEM${Date.now()}${Math.floor(Math.random() * 1000).toString().padStart(3, "0")}`;

      const diamonds = rechargeCode.currency === "points" ? 0 : Number(rechargeCode.amount_yuan);
      if (diamonds) {
        const cents = diamonds * 100;
        await postDiamonds(connection, data.userId, rechargeCode.id, "redeem",
          rechargeCode.currency === "ordinary" ? cents : 0, rechargeCode.currency === "vip" ? cents : 0, cents);
      }
      await connection.query(`UPDATE users SET points = ?, updated_at = UTC_TIMESTAMP() WHERE id = ?`, [remainingPoints, data.userId]);
      await connection.query(
        `INSERT INTO transactions
          (id, user_id, order_number, tool_page, description, points, actual_points, remaining_points, status, prompt, request_params, result_data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '成功', ?, ?, ?)`,
        [
          transactionId,
          data.userId,
          orderNumber,
          RECHARGE_TOOL_PAGE,
          `兑换码充值 ${Number(rechargeCode.amount_yuan)} 元`,
          points,
          points,
          remainingPoints,
          `兑换码充值 ${Number(rechargeCode.amount_yuan)} 元`,
          JSON.stringify({ kind: "recharge-code", codeId: rechargeCode.id, diamonds, amountYuan: Number(rechargeCode.amount_yuan) }),
          JSON.stringify({ kind: "recharge-code", diamonds, amountYuan: Number(rechargeCode.amount_yuan), points }),
        ]
      );
      await connection.query(
        `UPDATE recharge_codes
         SET status = 'redeemed', redeemed_by = ?, transaction_id = ?, redeemed_at = UTC_TIMESTAMP()
         WHERE id = ?`,
        [data.userId, transactionId, rechargeCode.id]
      );

      await connection.commit();
      return { points, diamonds, remainingPoints, transactionId };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }
}

export const rechargeCodeManager = new RechargeCodeManager();
