'use strict';

const winston = require('winston');
const { instance } = require('./database');
const { QueryTypes } = require('sequelize');

/** 獲取資料庫實例
 *
 * @param {string} dbName - 資料庫名稱 ('db1' 或 'db2')
 * @returns {Object} Sequelize 實例
 */
const getDb = (dbName) => {
  if (dbName === 'db1') {
    return instance.dbA.instance;
  } else if (dbName === 'db2') {
    return instance.dbB.instance;
  } else {
    throw new Error(`Invalid database name: ${dbName}`);
  }
};

/** 獲取資料庫中的所有表名
 *
 * @param {string} dbName - 資料庫名稱
 * @returns {Promise<Array<string>>} 表名陣列
 */
const getTables = async (dbName) => {
  const db = getDb(dbName);
  const query = `
    SELECT TABLE_NAME
    FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = DATABASE()
    ORDER BY TABLE_NAME
  `;

  const results = await db.query(query, {
    type: QueryTypes.SELECT,
  });

  return results.map((row) => row.TABLE_NAME);
};

/** 獲取表結構資訊
 *
 * @param {string} dbName - 資料庫名稱
 * @param {string} tableName - 表名
 * @returns {Promise<Array>} 表結構資訊
 */
const getTableSchema = async (dbName, tableName) => {
  const db = getDb(dbName);

  // 使用 SHOW FULL COLUMNS 來獲取表結構（包含 Comment 欄位）
  const query = `SHOW FULL COLUMNS FROM ${tableName}`;

  const results = await db.query(query, {
    type: QueryTypes.SELECT,
  });

  return results;
};

/** 獲取可搜尋的欄位（文字類型欄位）
 *
 * @param {Object} db - 資料庫實例
 * @param {string} tableName - 表名
 * @returns {Promise<string>} 逗號分隔的欄位名稱
 */
const getSearchableColumns = async (db, tableName) => {
  const query = `DESCRIBE ${tableName}`;
  const columns = await db.query(query, {
    type: QueryTypes.SELECT,
  });

  const searchableColumns = columns
    .filter((col) => {
      const type = col.Type.toLowerCase();
      return type.includes('varchar') || type.includes('text') || type.includes('char');
    })
    .map((col) => col.Field);

  return searchableColumns.length > 0 ? searchableColumns.join(', ') : null;
};

/** 分頁查詢表資料
 *
 * @param {string} dbName - 資料庫名稱
 * @param {string} tableName - 表名
 * @param {Object} options - 查詢選項
 * @param {number} options.page - 頁碼（從 1 開始）
 * @param {number} options.limit - 每頁筆數
 * @param {string} options.whereClause - WHERE 條件（不含 WHERE 關鍵字）
 * @param {string} options.sortBy - 排序欄位
 * @param {string} options.sortOrder - 排序方向 ('ASC' 或 'DESC')
 * @returns {Promise<Object>} 包含資料和分頁資訊的物件
 */
const getTableData = async (dbName, tableName, options = {}) => {
  const { page = 1, limit = 20, whereClause = '', sortBy = '', sortOrder = 'ASC' } = options;
  const offset = (page - 1) * limit;
  const db = getDb(dbName);

  let query = `SELECT * FROM ${tableName}`;
  let countQuery = `SELECT COUNT(*) as total FROM ${tableName}`;
  const replacements = {};

  // WHERE 條件
  if (whereClause && whereClause.trim()) {
    const whereCondition = ` WHERE ${whereClause.trim()}`;
    query += whereCondition;
    countQuery += whereCondition;
  }

  // 排序
  if (sortBy) {
    // 驗證 sortOrder 只能是 ASC 或 DESC
    const validSortOrder = sortOrder.toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
    query += ` ORDER BY ${sortBy} ${validSortOrder}`;
  }

  // 分頁
  query += ` LIMIT :limit OFFSET :offset`;
  replacements.limit = parseInt(limit);
  replacements.offset = parseInt(offset);

  // 執行查詢
  const [data, countResult] = await Promise.all([
    db.query(query, {
      replacements,
      type: QueryTypes.SELECT,
    }),
    db.query(countQuery, {
      replacements: {},
      type: QueryTypes.SELECT,
    }),
  ]);

  const total = countResult[0].total;
  const totalPages = Math.ceil(total / limit);

  return {
    data,
    total,
    page: parseInt(page),
    limit: parseInt(limit),
    totalPages,
  };
};

/** 更新資料行
 *
 * @param {string} dbName - 資料庫名稱
 * @param {string} tableName - 表名
 * @param {Object} primaryKeyValues - 主鍵值
 * @param {Object} data - 要更新的資料
 * @param {Object} options - 選項
 * @param {Object} options.transaction - Sequelize 交易物件
 * @returns {Promise<void>}
 */
const updateTableRow = async (dbName, tableName, primaryKeyValues, data, options = {}) => {
  const { transaction } = options;
  const db = getDb(dbName);

  // 建構 UPDATE 語句
  const updateFields = Object.keys(data)
    .map((key) => `${key} = :${key}`)
    .join(', ');

  if (!updateFields) {
    throw new Error('No fields to update');
  }

  // 動態構建 WHERE 條件（支持複合主鍵）
  const whereConditions = Object.keys(primaryKeyValues)
    .map((key) => `${key} = :pk_${key}`)
    .join(' AND ');

  const query = `UPDATE ${tableName} SET ${updateFields} WHERE ${whereConditions}`;

  // 合併參數（更新欄位 + 主鍵值）
  const replacements = {
    ...data,
    ...Object.fromEntries(Object.entries(primaryKeyValues).map(([k, v]) => [`pk_${k}`, v])),
  };

  const queryOptions = {
    replacements,
    type: QueryTypes.UPDATE,
  };

  if (transaction) {
    queryOptions.transaction = transaction;
  }

  await db.query(query, queryOptions);
};


/** 根據 ID 獲取單筆資料
 *
 * @param {string} dbName - 資料庫名稱
 * @param {string} tableName - 表名
 * @param {string|number} id - 資料 ID
 * @returns {Promise<Object|null>} 資料物件或 null
 */
const getTableRowById = async (dbName, tableName, id) => {
  const db = getDb(dbName);

  const query = `SELECT * FROM ${tableName} WHERE id = :id LIMIT 1`;
  const replacements = { id };

  const results = await db.query(query, {
    replacements,
    type: QueryTypes.SELECT,
  });

  return results.length > 0 ? results[0] : null;
};

/** 根據主鍵值獲取單筆資料
 *
 * @param {string} dbName - 資料庫名稱
 * @param {string} tableName - 表名
 * @param {Object} primaryKeyValues - 主鍵值
 * @returns {Promise<Object|null>} 資料物件或 null
 */
const getTableRowByPrimaryKeys = async (dbName, tableName, primaryKeyValues) => {
  const db = getDb(dbName);

  // 動態構建 WHERE 條件
  const whereConditions = Object.keys(primaryKeyValues)
    .map((key) => `${key} = :${key}`)
    .join(' AND ');

  const query = `SELECT * FROM ${tableName} WHERE ${whereConditions} LIMIT 1`;

  const results = await db.query(query, {
    replacements: primaryKeyValues,
    type: QueryTypes.SELECT,
  });

  return results.length > 0 ? results[0] : null;
};

module.exports = {
  getTables,
  getTableSchema,
  getTableData,
  updateTableRow,
  getTableRowById,
  getTableRowByPrimaryKeys,
  getDb, // 導出給其他模組使用（如需要）
};