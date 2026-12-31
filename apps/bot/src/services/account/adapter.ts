import type { Account, Adapter, NewUser, User, VerificationStore } from '@rttnd/gau'

type AuthDatabase = Pick<D1Database, 'prepare' | 'batch'>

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

/** D1 must create the Discord identity, player and their mapping in one transaction. */
export function createAccountAdapter(db: AuthDatabase, replacingSteam = false): Adapter {
  const userFields = 'u.id, u.name, u.image, u.role, u.session_version AS sessionVersion'
  function getUser(id: string) {
    return db.prepare(`SELECT ${userFields} FROM auth_users u WHERE u.id = ?`).bind(id).first<User>()
  }

  async function getAccounts(userId: string): Promise<Account[]> {
    const rows = await db
      .prepare(
        'SELECT user_id AS userId, provider, provider_account_id AS providerAccountId FROM auth_accounts WHERE user_id = ?',
      )
      .bind(userId)
      .all<Account>()
    // Only the Steam callback may replace a link. Gau otherwise rejects it before commitSignIn.
    return replacingSteam ? rows.results.filter(account => account.provider !== 'steam') : rows.results
  }

  function insertUser(id: string, data: NewUser) {
    return db
      .prepare("INSERT INTO auth_users (id, name, image, role, created_at) VALUES (?, ?, ?, 'user', ?)")
      .bind(id, data.name ?? null, data.image ?? null, Date.now())
  }

  function conflict(error: unknown): 'conflict' {
    if (error instanceof Error && error.message.includes('UNIQUE constraint failed')) return 'conflict'
    throw error
  }

  return {
    verification: createVerificationStore(db),
    getUser,
    getAccounts,
    getUserByEmail: async () => null,
    async getUserByAccount(provider, id) {
      return db
        .prepare(`SELECT ${userFields} FROM auth_users u
        JOIN auth_accounts a ON a.user_id = u.id WHERE a.provider = ? AND a.provider_account_id = ?`)
        .bind(provider, id)
        .first<User>()
    },
    async getUserAndAccounts(id) {
      const { results } = await db
        .prepare(`SELECT ${userFields}, a.provider, a.provider_account_id AS providerAccountId
        FROM auth_users u LEFT JOIN auth_accounts a ON a.user_id = u.id WHERE u.id = ?`)
        .bind(id)
        .all<User & { provider: string | null; providerAccountId: string | null }>()
      if (!results[0]) return null
      const { name, image, role, sessionVersion } = results[0]
      const accounts = results.flatMap(({ provider, providerAccountId }) =>
        provider && providerAccountId ? [{ userId: id, provider, providerAccountId }] : [],
      )
      return { user: { id, name, image, role, sessionVersion }, accounts }
    },
    async createUser(data) {
      const id = data.id ?? crypto.randomUUID()
      await insertUser(id, data).run()
      return (await getUser(id))!
    },
    async createUserWithAccount({ user, account, claimEmail }) {
      const discordId = account.providerAccountId
      if (claimEmail || account.provider !== 'discord' || !/^\d{1,20}$/.test(discordId))
        throw new Error('Invalid Discord identity')
      try {
        await db.batch([
          insertUser(user.id, user),
          db
            .prepare("INSERT INTO auth_accounts (user_id, provider, provider_account_id) VALUES (?, 'discord', ?)")
            .bind(user.id, discordId),
          db
            .prepare(
              'INSERT INTO players (id, display_name, avatar_url, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING',
            )
            .bind(discordId, user.name ?? discordId, user.image ?? null, Date.now()),
          db
            .prepare('INSERT INTO account_players (account_id, player_id, discord_id) VALUES (?, ?, ?)')
            .bind(user.id, discordId, discordId),
        ])
      } catch (error) {
        return conflict(error)
      }
      return (await getUser(user.id))!
    },
    async commitSignIn({ expected, account, isNewAccount, claimEmail }) {
      const { id, role, sessionVersion } = expected
      const { provider, providerAccountId } = account
      if (claimEmail || expected.email || expected.emailVerified) return 'conflict'
      const current = db
        .prepare(`SELECT ${userFields} FROM auth_users u
        JOIN auth_accounts a ON a.user_id = u.id WHERE u.id = ? AND u.role = ? AND u.session_version = ?
        AND a.provider = ? AND a.provider_account_id = ?`)
        .bind(id, role ?? null, sessionVersion, provider, providerAccountId)
      if (!isNewAccount) return (await current.first<User>()) ?? 'conflict'
      if (provider !== 'steam' || !/^7656119\d{10}$/.test(providerAccountId)) throw new Error('Invalid Steam identity')
      // A competing owner fails the primary key and leaves the previous link intact.
      const replace = db
        .prepare(`INSERT INTO auth_accounts (user_id, provider, provider_account_id)
        SELECT id, 'steam', ? FROM auth_users WHERE id = ? AND role = ? AND session_version = ?
        ON CONFLICT(user_id, provider) DO UPDATE SET provider_account_id = excluded.provider_account_id`)
        .bind(providerAccountId, id, role ?? null, sessionVersion)
      try {
        const [, stored] = await db.batch<User>([replace, current])
        return stored!.results[0] ?? 'conflict'
      } catch (error) {
        return conflict(error)
      }
    },
    async incrementSessionVersion(id) {
      return Boolean(
        await db
          .prepare('UPDATE auth_users SET session_version = session_version + 1 WHERE id = ? RETURNING id')
          .bind(id)
          .first(),
      )
    },
    // CivUp never stores provider access or refresh tokens.
    rotateAccount: async () => false,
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
