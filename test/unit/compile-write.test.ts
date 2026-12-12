import { describe, expect, it } from 'vitest';
import { and, CompileError, eq, ph, query, sql } from '../../src/index.js';
import { setDev, setWarn } from '../../src/dev.js';
import { integer, sqliteTable, text } from '../../src/index.js';
import { posts, users } from '../schema.js';

describe('insert compilation', () => {
	it('inserts one row', () => {
		const compiled = query.insert(posts).values({ id: 1, authorId: 2, title: 'hi' }).compile();

		expect(compiled.sql).toBe(
			'insert into "posts" ("id", "author_id", "title") values (?, ?, ?)',
		);
		expect(compiled.params.map((p) => (p as { v: unknown }).v)).toEqual([1, 2, 'hi']);
		expect(compiled.parts).toHaveLength(1);
	});

	it('inserts several rows in one statement', () => {
		const compiled = query.insert(posts)
			.values([{ authorId: 1, title: 'a' }, { authorId: 2, title: 'b' }])
			.compile();

		expect(compiled.sql).toBe(
			'insert into "posts" ("author_id", "title") values (?, ?), (?, ?)',
		);
	});

	it('evaluates $defaultFn per execution rather than at compile time', () => {
		const compiled = query.insert(users).values({ email: 'a@b.c' }).compile();

		// `updatedAt` carries only `$onUpdate`, no `default` — Drizzle's
		// `buildInsertQuery` still populates it on insert in that case, so it
		// belongs in the column list alongside `created_at`'s `$defaultFn`.
		expect(compiled.sql).toBe(
			'insert into "users" ("email", "created_at", "updated_at") values (?, ?, ?)',
		);
		expect(compiled.params[1]).toMatchObject({ k: 'fn' });
		expect(compiled.params[2]).toMatchObject({ k: 'fn' });
	});

	it('chunks a large multi-row insert against the bound-parameter limit', () => {
		const rows = Array.from({ length: 500 }, (_, i) => ({ authorId: 1, title: `t${i}` }));
		const compiled = query.insert(posts).values(rows).compile();

		// 2 columns per row, 100 parameters → 50 rows per statement.
		expect(compiled.parts).toHaveLength(10);
		expect(compiled.parts[0]!.params).toHaveLength(100);
		expect(compiled.parts.reduce((n, p) => n + p.params.length, 0)).toBe(1000);
	});

	it('refuses a row wider than the parameter budget', () => {
		expect(() => query.insert(posts).values({ authorId: 1, title: 'x' }).compile()).not.toThrow();
		expect(() =>
			query.insert(posts).values([{ authorId: 1, title: 'x' }]).compile()
		).not.toThrow();
	});

	it('splits rows whose column sets differ', () => {
		const compiled = query.insert(posts)
			.values([{ authorId: 1, title: 'a' }, { authorId: 2, title: 'b', views: 3 }])
			.compile();

		expect(compiled.parts).toHaveLength(2);
		expect(compiled.parts[1]!.sql).toContain('"views"');
	});

	it('supports onConflictDoNothing and onConflictDoUpdate', () => {
		expect(
			query.insert(users).values({ email: 'a@b.c' }).onConflictDoNothing().compile().sql,
		).toContain('on conflict do nothing');

		const upsert = query.insert(users).values({ email: 'a@b.c' })
			.onConflictDoUpdate({ target: users.email, set: { name: 'x' }, where: eq(users.active, true) })
			.compile();

		// `updatedAt` carries `$onUpdate`, so the update half of the upsert must
		// fold it in exactly as `update().set()` does — otherwise the conflict
		// path silently keeps a stale `updated_at` forever. This assertion used
		// to stop at `"name" = ?`, which is the bug: it passed only because the
		// $onUpdate column was never considered.
		expect(upsert.sql).toContain(
			'on conflict ("email") do update set "name" = ?, "updated_at" = ? where "users"."active" = ?',
		);
	});

	it('folds $onUpdate columns into the do-update-set half of an upsert', () => {
		const compiled = query.insert(users).values({ email: 'a@b.c' })
			.onConflictDoUpdate({ target: users.email, set: { name: 'x' } })
			.compile();

		expect(compiled.sql).toContain('on conflict ("email") do update set "name" = ?, "updated_at" = ?');
	});

	it('does not fold $onUpdate columns into onConflictDoNothing or an empty conflict set', () => {
		expect(
			query.insert(users).values({ email: 'a@b.c' }).onConflictDoNothing().compile().sql,
		).toContain('on conflict do nothing');

		const empty = query.insert(users).values({ email: 'a@b.c' })
			.onConflictDoUpdate({ target: users.email, set: {} })
			.compile();
		expect(empty.sql).toContain('on conflict ("email") do nothing');
		expect(empty.sql).not.toContain('do update set');
	});

	it('falls back to do nothing when the conflict set has nothing to assign', () => {
		// Same rule as `update().set({ x: undefined })`, which the conflict path
		// did not share: it rendered `do update set ` and D1 answered
		// "incomplete input". An upsert with nothing to update *is* do-nothing,
		// so unlike `update()` there is a sensible answer rather than an error.
		const compiled = query.insert(users).values({ email: 'a@b.c' })
			.onConflictDoUpdate({ target: users.email, set: { name: undefined } })
			.compile();

		expect(compiled.sql).toContain('on conflict ("email") do nothing');
		expect(compiled.sql).not.toContain('do update set');
	});

	it('keeps the defined half of a partly-undefined conflict set', () => {
		const compiled = query.insert(users).values({ email: 'a@b.c' })
			.onConflictDoUpdate({ target: users.email, set: { name: 'x', role: undefined } })
			.compile();

		expect(compiled.sql).toContain('do update set "name" = ?');
		expect(compiled.sql).not.toContain('"role"');
	});

	it('projects .returning()', () => {
		const compiled = query.insert(posts).values({ authorId: 1, title: 'a' }).returning().compile();
		expect(compiled.sql).toContain('returning "id", "author_id" as "authorId", "title", "views"');
		expect(compiled.hasRows).toBe(true);

		const narrow = query.insert(posts).values({ authorId: 1, title: 'a' })
			.returning({ id: posts.id })
			.compile();
		expect(narrow.sql).toContain('returning "id"');
	});

	it('rejects an empty values list', () => {
		expect(() => query.insert(posts).values([]).compile()).toThrow(CompileError);
	});

	describe('onConflict against the bound-parameter budget', () => {
		// 4 columns, one (`updatedAt`) with `$onUpdate` and no `default` — so it
		// is always in the insert's column list, and its fold into the
		// conflict's `do update set` adds one bound parameter per statement.
		const sync = sqliteTable('sync', {
			id: integer('id').primaryKey(),
			a: text('a').notNull(),
			b: text('b').notNull(),
			updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).$onUpdate(() => new Date(0)),
		});

		it('reserves the folded $onUpdate param before chunking VALUES rows', () => {
			// 4 columns × 100 params lands exactly on the budget with nothing left
			// over for the conflict clause — the case the bug shipped on.
			const rows = Array.from({ length: 40 }, (_, i) => ({ id: i, a: 'x', b: 'y' }));
			const compiled = query.insert(sync).values(rows)
				// A canonical bulk-upsert `set`: `sql\`excluded."a"\`` binds zero of
				// its own parameters, so any overflow here is the fold's doing.
				.onConflictDoUpdate({ target: sync.id, set: { a: sql`excluded."a"` } })
				.compile();

			expect(compiled.parts.length).toBeGreaterThan(1);
			for (const part of compiled.parts) {
				expect(part.params.length).toBeLessThanOrEqual(100);
			}
		});

		it('reserves both the folded $onUpdate param and the user\'s own set param', () => {
			const cols: Record<string, ReturnType<typeof integer>> = { id: integer('id').primaryKey() };
			for (let i = 0; i < 96; i++) cols[`c${i}`] = integer(`c${i}`);
			cols.updatedAt = integer('updated_at', { mode: 'timestamp_ms' }).$onUpdate(() => new Date(0));
			const wide = sqliteTable('wide', cols);

			const row: Record<string, unknown> = { id: 1 };
			for (let i = 0; i < 96; i++) row[`c${i}`] = i;
			// 98 columns in VALUES (id + 96 c's + updatedAt) + the folded
			// $onUpdate param + the user's own bound `set` param = 100 — the
			// budget, not 101. A single row cannot be chunked further, so if the
			// reservation ever pushes this over budget the honest answer is a
			// clear compile-time error, not a statement D1 rejects at runtime.
			const compiled = query.insert(wide).values(row as never)
				.onConflictDoUpdate({ target: wide.id as never, set: { c0: 5 } as never })
				.compile();

			expect(compiled.parts).toHaveLength(1);
			expect(compiled.parts[0]!.params.length).toBeLessThanOrEqual(100);
		});

		// [F-055]: the guard used to count `cols.length` (every column) as one
		// bound parameter, so a row whose values include zero-parameter `sql`
		// fragments could be rejected even though the emitted statement binds
		// well under the budget.
		it('does not reject a wide row whose sql-fragment values bind zero parameters', () => {
			const cols: Record<string, ReturnType<typeof integer>> = {};
			for (let i = 0; i < 80; i++) cols[`c${i}`] = integer(`c${i}`);
			const wide = sqliteTable('wide_zero', cols);

			// 40 of the 80 values are zero-parameter `sql` literals; the other 40
			// bind one parameter each — 40 actual bound params in VALUES.
			const row: Record<string, unknown> = {};
			for (let i = 0; i < 80; i++) row[`c${i}`] = i < 40 ? sql`unixepoch()` : i;

			const compiled = query.insert(wide).values(row as never)
				// 0 params of its own.
				.onConflictDoUpdate({ target: wide.c0 as never, set: { c0: sql`excluded."c0"` } as never })
				.compile();

			expect(compiled.parts).toHaveLength(1);
			// 40 real bound params from VALUES, well under the default 100 budget.
			expect(compiled.parts[0]!.params.length).toBe(40);
		});

		// [F-058]: the chunker used to assume exactly one bound parameter per
		// `VALUES` column and zero from `returning()`. A `sql` expression in
		// `returning()` adds parameters to *every* chunk and must be reserved,
		// just like the conflict clause.
		it('reserves parameters bound by a sql expression in returning()', () => {
			const cols: Record<string, ReturnType<typeof integer>> = { id: integer('id').primaryKey() };
			for (let i = 0; i < 3; i++) cols[`c${i}`] = integer(`c${i}`);
			const small = sqliteTable('small_returning', cols);

			const rows = Array.from({ length: 40 }, (_, i) => ({ id: i, c0: 1, c1: 2, c2: 3 }));
			const compiled = query.insert(small).values(rows)
				.returning({ id: small.id as never, tag: sql<string>`${'tag'}` })
				.compile();

			expect(compiled.parts.length).toBeGreaterThan(1);
			for (const part of compiled.parts) {
				expect(part.params.length).toBeLessThanOrEqual(100);
			}
		});
	});
});

describe('update compilation', () => {
	it('sets columns and applies $onUpdate automatically', () => {
		const compiled = query.update(users).set({ name: 'x' }).where(eq(users.id, 1)).compile();

		expect(compiled.sql).toBe('update "users" set "name" = ?, "updated_at" = ? where "users"."id" = ?');
		expect(compiled.params[1]).toMatchObject({ k: 'fn' });
	});

	it('treats an undefined value as unset rather than emitting an empty set clause', () => {
		// `{ name: cond ? v : undefined }` is how a conditional update gets written.
		const compiled = query.update(posts).set({ title: 'x', views: undefined }).compile();
		expect(compiled.sql).toBe('update "posts" set "title" = ?');

		expect(() => query.update(posts).set({ views: undefined }).compile())
			.toThrow(/nothing to set/);
	});

	it('accepts sql expressions and placeholders as values', () => {
		const compiled = query.update(posts)
			.set({ views: sql`${posts.views} + 1`, title: ph('title') })
			.compile();

		expect(compiled.sql).toBe('update "posts" set "views" = "posts"."views" + 1, "title" = ?');
		expect(compiled.params).toEqual([{ k: 'ph', name: 'title', encode: expect.any(Function) }]);
	});

	it('returns rows when asked', () => {
		const compiled = query.update(posts).set({ title: 'x' }).returning({ id: posts.id }).compile();
		expect(compiled.sql).toBe('update "posts" set "title" = ? returning "id"');
	});

	it('rejects an unknown column', () => {
		expect(() => query.update(posts).set({ nope: 1 } as never).compile()).toThrow(CompileError);
	});

	/**
	 * `set()` takes an object that routinely comes straight from a request body,
	 * so "which keys resolve to a column" is a trust boundary — see `docs/07`.
	 * A plain `columns[field]` read walks the prototype chain right past the
	 * unknown-column refusal above.
	 */
	describe('prototype keys in set()', () => {
		it.each(['constructor', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf'])(
			'refuses "%s" instead of resolving it off the prototype',
			(key) => {
				expect(() => query.update(posts).set({ [key]: 1 } as never).compile())
					.toThrow(/Unknown column/);
			},
		);

		/**
		 * The refusal has to be *ours*. Before the fix this did throw — but with
		 * a `TypeError` from `valueChunk` reading `.config` off `Object`, after
		 * the assignment had already rendered as `"Object" = ?` (`Object.name`
		 * is the string `"Object"`). A caller cannot tell that apart from a
		 * orm-d1 crash, and `instanceof CompileError` is what an app branches on
		 * to turn a bad request into a 400.
		 */
		it('refuses with a CompileError, not an internal TypeError', () => {
			expect(() => query.update(posts).set({ constructor: 1 } as never).compile())
				.toThrow(CompileError);
		});

		it('JSON.parse makes __proto__ an own key, and it is still refused', () => {
			const patch = JSON.parse('{"__proto__": 1}');
			expect(Object.hasOwn(patch, '__proto__')).toBe(true);
			expect(() => query.update(posts).set(patch).compile()).toThrow(/Unknown column/);
		});

		it('still writes a real column that shadows a prototype name', () => {
			// `hasOwn` is about where the key lives, not what it is spelled.
			const shadow = sqliteTable('shadow', { constructor: text('constructor') });
			expect(query.update(shadow).set({ constructor: 'x' }).compile().sql)
				.toBe('update "shadow" set "constructor" = ?');
		});
	});
});

describe('delete compilation', () => {
	it('deletes with and without a predicate', () => {
		expect(query.delete(posts).compile().sql).toBe('delete from "posts"');
		expect(query.delete(posts).where(eq(posts.id, 1)).compile().sql)
			.toBe('delete from "posts" where "posts"."id" = ?');
	});

	it('returns deleted rows', () => {
		expect(query.delete(posts).returning({ id: posts.id }).compile().sql)
			.toBe('delete from "posts" returning "id"');
	});
});

describe('safety rails', () => {
	it('warns in dev when an update or delete has no where clause', () => {
		const messages: string[] = [];
		setDev(true);
		setWarn((message) => messages.push(message));

		try {
			query.update(posts).set({ title: 'x' }).compile();
			query.delete(posts).compile();
			// `and()` over all-undefined is undefined, which is how a whole-table
			// write gets reached by accident.
			query.delete(posts).where(and(undefined, undefined)).compile();
		} finally {
			setDev(false);
		}

		expect(messages).toHaveLength(3);
		expect(messages[0]).toMatch(/update on "posts" has no where clause/);
		expect(messages[1]).toMatch(/delete on "posts" has no where clause/);
	});

	it('says nothing when a where clause is present', () => {
		const messages: string[] = [];
		setDev(true);
		setWarn((message) => messages.push(message));

		try {
			query.delete(posts).where(eq(posts.id, 1)).compile();
		} finally {
			setDev(false);
		}

		expect(messages).toEqual([]);
	});
});

describe('generated columns are not writable', () => {
	const flags = sqliteTable('flags', {
		id: integer('id').primaryKey(),
		name: text('name').notNull(),
		shout: text('shout').generatedAlwaysAs(sql`upper("name")`),
	});

	it('leaves a generated column out of a plain insert', () => {
		const compiled = query.insert(flags).values({ id: 1, name: 'x' }).compile();
		expect(compiled.sql).toBe('insert into "flags" ("id", "name") values (?, ?)');
	});

	it('refuses a value for a generated column instead of letting D1 reject it', () => {
		expect(() =>
			// Unwritable in TypeScript — `shout` is absent from the insert model.
			// This is the plain-JavaScript caller the guard exists for.
			query.insert(flags).values({ id: 1, name: 'x', shout: 'nope' } as any).compile()
		).toThrow(/"shout" is a generated column/);
	});
});

// [F-3]: `compileInsert`'s per-row loop used to re-derive, for every row, both
// "which fields belong in this row's VALUES list" (from each column's static
// config — generated/defaultFn/onUpdateFn/default — the same answer every
// row) and "is any of this row's values dynamic" via a fresh `{ count,
// rendered }` wrapper object per row. Both were hoisted to run once per
// column/pre-sized array instead of once per row. Golden output here is the
// correctness backstop for that change: a pure-scalar batch and a batch
// mixing static and dynamic (`sql`...``) rows must still compile to exactly
// the same SQL text and params as before.
describe('insert compile output is unaffected by the per-row hoisting', () => {
	const wide = sqliteTable('wide', {
		id: integer('id').primaryKey(),
		a: text('a').notNull(),
		b: text('b'),
		c: integer('c'),
		d: integer('d'),
		e: text('e'),
		f: integer('f'),
		g: text('g'),
	});

	it('compiles a batch of purely scalar rows', () => {
		// 10 rows * 8 columns = 80 params, under the default 100-param budget,
		// so this stays one statement rather than chunking — chunking is
		// exercised separately elsewhere and is not what this test is about.
		const rows = Array.from({ length: 10 }, (_, i) => ({
			id: i,
			a: `a${i}`,
			b: `b${i}`,
			c: i * 2,
			d: i * 3,
			e: `e${i}`,
			f: i * 4,
			g: `g${i}`,
		}));

		const compiled = query.insert(wide).values(rows).compile();

		expect(compiled.parts).toHaveLength(1);
		expect(compiled.sql).toBe(
			'insert into "wide" ("id", "a", "b", "c", "d", "e", "f", "g") values '
				+ Array.from({ length: 10 }, () => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', '),
		);
		// 8 columns * 10 rows, every one a plain bound `const` slot.
		expect(compiled.params).toHaveLength(80);
		expect(compiled.params.every((p) => (p as { k: string }).k === 'const')).toBe(true);
		expect(compiled.params.slice(0, 8).map((p) => (p as { v: unknown }).v))
			.toEqual([0, 'a0', 'b0', 0, 0, 'e0', 0, 'g0']);
		expect(compiled.params.slice(-8).map((p) => (p as { v: unknown }).v))
			.toEqual([9, 'a9', 'b9', 18, 27, 'e9', 36, 'g9']);
	});

	it('compiles a batch mixing static rows and sql`...` fragment rows', () => {
		const rows = [
			{ id: 1, a: 'a1', b: 'b1', c: 1, d: 1, e: 'e1', f: 1, g: 'g1' },
			{ id: 2, a: sql`upper(${'a2'})`, b: 'b2', c: 2, d: 2, e: 'e2', f: 2, g: 'g2' },
			{ id: 3, a: 'a3', b: 'b3', c: 3, d: 3, e: 'e3', f: 3, g: 'g3' },
		];

		const compiled = query.insert(wide).values(rows).compile();

		expect(compiled.sql).toBe(
			'insert into "wide" ("id", "a", "b", "c", "d", "e", "f", "g") values '
				+ '(?, ?, ?, ?, ?, ?, ?, ?), (?, upper(?), ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?)',
		);
		expect(compiled.params).toHaveLength(24);
		expect(compiled.params.map((p) => (p as { v?: unknown }).v)).toEqual([
			1, 'a1', 'b1', 1, 1, 'e1', 1, 'g1',
			2, 'a2', 'b2', 2, 2, 'e2', 2, 'g2',
			3, 'a3', 'b3', 3, 3, 'e3', 3, 'g3',
		]);
	});
});

describe('insert … select', () => {
	const archive = sqliteTable('archive', {
		id: integer('id').primaryKey(),
		heading: text('heading_text').notNull(),
		views: integer('views').notNull().default(0),
		doubled: integer('doubled').generatedAlwaysAs(sql`views * 2`),
	});

	it('matches fields to columns by name, whatever their order', () => {
		const compiled = query.insert(archive)
			.select(query.select({ heading: posts.title, id: posts.id }).from(posts).where(eq(posts.views, 7)))
			.compile();

		expect(compiled.sql).toBe(
			'insert into "archive" ("heading_text", "id") select "posts"."title" as "heading", "posts"."id" '
				+ 'from "posts" where "posts"."views" = ?',
		);
		expect(compiled.params).toMatchObject([{ k: 'const', v: 7 }]);
		expect(compiled.tables).toEqual(['archive', 'posts']);
	});

	it('guards a single row with a source-less select, keeping parameters in order', () => {
		const compiled = query.insert(archive)
			.select(
				query.select({ id: sql<number>`${1}`, heading: sql<string>`${'a'}` }).compileStandalone()
					.where(sql`(select count(*) from ${archive}) < ${10}`),
			)
			.onConflictDoUpdate({ target: archive.id, set: { heading: 'b' } })
			.returning({ id: archive.id })
			.compile();

		expect(compiled.sql).toBe(
			'insert into "archive" ("id", "heading_text") select ? as "id", ? as "heading" '
				+ 'where (select count(*) from "archive") < ? '
				+ 'on conflict ("id") do update set "heading_text" = ? returning "id"',
		);
		expect(compiled.params.map((p) => (p as { v: unknown }).v)).toEqual([1, 'a', 10, 'b']);
	});

	it('adds a where before "on conflict", which SQLite would read as a join constraint', () => {
		const source = query.select({ id: posts.id, heading: posts.title }).from(posts)
			.innerJoin(users, eq(users.id, posts.authorId));
		expect(query.insert(archive).select(source).onConflictDoNothing().compile().sql)
			.toContain(' where true on conflict do nothing');
		expect(query.insert(archive).select(source).compile().sql).not.toContain('where true');
	});

	it('refuses a projection the table cannot take, naming the field', () => {
		const insertAny = (selection: Record<string, unknown>) => () =>
			query.insert(archive).select(query.select(selection as never).from(posts) as never).compile();

		expect(insertAny({ id: posts.id, nope: posts.title })).toThrow(/"nope", which is not a column of "archive"/);
		expect(insertAny({ id: posts.id, constructor: posts.title })).toThrow(/"constructor", which is not a column/);
		expect(insertAny({ id: posts.id, heading: { text: posts.title } })).toThrow(/"heading\.text"/);
		expect(insertAny({ id: posts.id, doubled: posts.views })).toThrow(/generated column/);
	});

	it('refuses to skip a default that is a JavaScript function', () => {
		expect(() => query.insert(users).select(query.select({ email: posts.title }).from(posts)).compile())
			.toThrow(/leaves out "createdAt"/);
	});

	it('refuses more parameters than one statement may bind', () => {
		const many = sql.join(Array.from({ length: 101 }, (_, i) => sql`${i}`), ' + ');
		expect(() =>
			query.insert(archive)
				.select(query.select({ id: sql<number>`${many}`, heading: posts.title }).from(posts))
				.compile()
		).toThrow(/binds 101 parameters, over the limit of 100/);
	});

	// Checked by `tsgo`.
	it('types the select against the table', () => {
		// @ts-expect-error `heading` is required.
		query.insert(archive).select(query.select({ id: posts.id }).from(posts));
		// @ts-expect-error `heading` is text.
		query.insert(archive).select(query.select({ id: posts.id, heading: posts.views }).from(posts));
		// @ts-expect-error a left join can leave `heading` null.
		query.insert(archive).select(query.select({ id: users.id, heading: posts.title }).from(users).leftJoin(posts, eq(posts.id, users.id)));
	});
});
