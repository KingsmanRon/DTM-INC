# Migration history repair (metadata only)

This only records history; it runs no migration SQL. All 9 release
migrations were executed manually on 9 December 2026 and verified
independently. The production history table still holds only these 4
versions:

- `20260629072505`
- `20261018054719`
- `20261018054722`
- `20261018054726`

This repair records the remaining **72** of the repository's 76 versions as
applied. That is the 63 baseline versions production already had, plus the 9
executed manually:

- `20261016071633`
- `20261206090000`
- `20261206090200`
- `20261207090000`
- `20261207090100`
- `20261208090000`
- `20261208090100`
- `20261208090200`
- `20261208090300`

`migration repair` writes only to `supabase_migrations.schema_migrations`,
so no migration SQL runs. Run it from a checkout of the commit that was
deployed, because the recorded statements come from those files.

## 1. Before (read-only)

```bash
npx -y supabase@3.5.0 link --project-ref "$PROD_REF"
```
```bash
npx -y supabase@3.5.0 migration list --remote
```
Expect 76 local versions and only the 4 above on the remote.

## 2. Repair

```bash
VERSIONS=$(ls supabase/migrations/*.sql | xargs -n1 basename | cut -d_ -f1 | sort -u | grep -vxF -e 20260629072505 -e 20261018054719 -e 20261018054722 -e 20261018054726 | tr '\n' ' '); echo "$VERSIONS" | wc -w
```
The count must be **72**. Otherwise, stop.
```bash
npx -y supabase@3.5.0 migration repair --remote --status applied $VERSIONS
```

## 3. After (read-only)

```bash
npx -y supabase@3.5.0 migration list --remote
```
Every one of the 76 versions now shows both a local and a remote entry.
```bash
npx -y supabase@3.5.0 db push --remote --dry-run
```
It must report that the remote database is up to date and list **no**
migrations. If it lists any, stop: do not push.

## Undo (metadata only)

```bash
npx -y supabase@3.5.0 migration repair --remote --status reverted $VERSIONS
```

Never run `db push` without `--dry-run` for these versions. Their SQL has
already been executed.
