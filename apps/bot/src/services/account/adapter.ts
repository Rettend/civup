import type { Account, Adapter, NewAccount, User, VerificationStore } from '@rttnd/gau/core'

type AuthDatabase = Pick<D1Database, 'prepare' | 'batch'>

interface UserRow {
  id: string
  name: string | null
  image: string | null
  role: string
}

export function createVerificationStore(db: AuthDatabase): VerificationStore {
  return {
    async get(id) {
      return db
        .prepare('SELECT id, value, expires_at AS expiresAt, version FROM auth_verifications WHERE id = ?')
        .bind(id)
        .first()
    },
    async set(record, expectedVersion) {
      const statement =
        expectedVersion === null
          ? db
              .prepare(
                'INSERT INTO auth_verifications (id, value, expires_at, version) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING id',
              )
              .bind(record.id, record.value, record.expiresAt, record.version)
          : db
              .prepare(
                'UPDATE auth_verifications SET value = ?, expires_at = ?, version = ? WHERE id = ? AND version = ? AND expires_at > ? RETURNING id',
              )
              .bind(record.value, record.expiresAt, record.version, record.id, expectedVersion, Date.now())
      return Boolean(await statement.first())
    },
    async deleteExpired(now) {
      await db.prepare('DELETE FROM auth_verifications WHERE expires_at <= ?').bind(now).run()
    },
  }
}

/** Raw D1 keeps Gau's atomic contract independent of its newer Drizzle peer version. */
export function createAccountAdapter(db: AuthDatabase): Adapter {
  async function getUser(id: string): Promise<User | null> {
    return db.prepare('SELECT id, name, image, role FROM auth_users WHERE id = ?').bind(id).first<UserRow>()
  }

  async function getAccounts(userId: string): Promise<Account[]> {
    const rows = await db
      .prepare(
        'SELECT user_id AS userId, provider, provider_account_id AS providerAccountId FROM auth_accounts WHERE user_id = ?',
      )
      .bind(userId)
      .all<Account>()
    return rows.results
  }

  async function linkAccount(data: NewAccount) {
    if (data.provider === 'discord') {
      if (!/^\d{1,20}$/.test(data.providerAccountId)) throw new Error('Invalid Discord identity')
      const user = await getUser(data.userId)
      if (!user) throw new Error('Missing account')
      await db.batch([
        db
          .prepare('INSERT INTO auth_accounts (user_id, provider, provider_account_id) VALUES (?, ?, ?)')
          .bind(data.userId, 'discord', data.providerAccountId),
        db
          .prepare(
            'INSERT INTO players (id, display_name, avatar_url, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING',
          )
          .bind(data.providerAccountId, user.name ?? data.providerAccountId, user.image ?? null, Date.now()),
        db
          .prepare('INSERT INTO account_players (account_id, player_id, discord_id) VALUES (?, ?, ?)')
          .bind(data.userId, data.providerAccountId, data.providerAccountId),
      ])
      return
    }
    if (data.provider !== 'steam' || !/^7656119\d{10}$/.test(data.providerAccountId))
      throw new Error('Invalid Steam identity')
    // Replacing a verified link is one statement. A competing owner fails the identity PK,
    // rolling back the replacement; historical participants and accepted rosters are untouched.
    await db
      .prepare(`INSERT INTO auth_accounts (user_id, provider, provider_account_id) VALUES (?, 'steam', ?)
      ON CONFLICT(user_id, provider) DO UPDATE SET provider_account_id = excluded.provider_account_id`)
      .bind(data.userId, data.providerAccountId)
      .run()
  }

  return {
    verification: createVerificationStore(db),
    getUser,
    getAccounts,
    getUserByEmail: async () => null,
    async getUserByAccount(provider, id) {
      return db
        .prepare(`SELECT u.id, u.name, u.image, u.role FROM auth_users u
        JOIN auth_accounts a ON a.user_id = u.id WHERE a.provider = ? AND a.provider_account_id = ?`)
        .bind(provider, id)
        .first<UserRow>()
    },
    async getUserAndAccounts(id) {
      const user = await getUser(id)
      return user ? { user, accounts: await getAccounts(id) } : null
    },
    async createUser(data) {
      const id = crypto.randomUUID()
      await db
        .prepare("INSERT INTO auth_users (id, name, image, role, created_at) VALUES (?, ?, ?, 'user', ?)")
        .bind(id, data.name ?? null, data.image ?? null, Date.now())
        .run()
      return (await getUser(id))!
    },
    linkAccount,
    async updateAccount() {
      // Ordinary identity login needs no stored Discord OAuth tokens. Steam issues none.
    },
    async unlinkAccount({ userId, provider, providerAccountId, loginProviders }) {
      if (provider === 'discord') {
        const accounts = await getAccounts(userId)
        if (!accounts.some(account => account.provider === provider && account.providerAccountId === providerAccountId))
          return 'not_found'
        return accounts.length === 1 ? 'last_account' : 'last_login'
      }
      const removed = await db
        .prepare(`DELETE FROM auth_accounts WHERE user_id = ? AND provider = ? AND provider_account_id = ?
        AND (SELECT COUNT(*) FROM auth_accounts WHERE user_id = ?) > 1
        AND EXISTS (SELECT 1 FROM auth_accounts WHERE user_id = ? AND provider != ? AND provider IN (SELECT value FROM json_each(?)))
        RETURNING user_id`)
        .bind(userId, provider, providerAccountId, userId, userId, provider, JSON.stringify(loginProviders))
        .first()
      if (removed) return 'unlinked'
      const accounts = await getAccounts(userId)
      if (!accounts.some(account => account.provider === provider && account.providerAccountId === providerAccountId))
        return 'not_found'
      return accounts.length <= 1 ? 'last_account' : 'last_login'
    },
    async updateUser(data) {
      const user = await getUser(data.id)
      if (!user) throw new Error('Missing account')
      // Roles are assigned manually, never through provider profiles or session claims.
      await db
        .prepare('UPDATE auth_users SET name = ?, image = ? WHERE id = ?')
        .bind(
          data.name === undefined ? (user.name ?? null) : data.name,
          data.image === undefined ? (user.image ?? null) : data.image,
          data.id,
        )
        .run()
      return (await getUser(data.id))!
    },
    async deleteUser() {
      throw new Error('Account removal requires a separate history review')
    },
  }
}
