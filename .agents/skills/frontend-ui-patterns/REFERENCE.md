# Frontend UI Patterns Reference

## Pages

A page is a client component in `src/web/pages/<area>/page.tsx`, registered with a `pageRoute(...)` line in `src/web/router.tsx`. It reads with `useApiQuery` and sets its breadcrumbs:

```tsx
// src/web/pages/backups/page.tsx
export default function BackupsPage() {
    const rows = useApiQuery(appContracts.listBackups, {});
    return (
        <PageShell>
            <PageHeader title="Backups" description="Backup schedules and recovery points." />
            <BreadcrumbSetter items={[{ name: "Backups", url: "/backups" }]} />
            {rows.data && <BackupsTable data={rows.data} />}
        </PageShell>
    );
}
```

What a person may open or change is decided by the API handler (`authorize`, `src/api/authorize.ts`). The page asks `usePermissions()` and wraps controls in `<Can>` only to hide what the API would refuse.

Links use `Link` from `@/web/components/ui/link` (`<Link href="/compute/c-1?tab=servers">`). In a handler, `const navigate = useNavigate(); navigate({ href })` from `@tanstack/react-router`; the query string comes from `useSearchParams` in `@/web/lib/hooks/use-search-params`.

## Forms: react-hook-form + Zod + API contracts

A form saves through a contract in `src/shared/contracts/app`, whose body schema is the form's Zod model. `useApiForm(contract, { form, input })` returns the `mutation` the form components take; a 422 lands on the fields, any other problem in `problem`.

### Settings card

`SettingsFormCard` owns the success toast, reset-after-save, and the dirty-only `UnsavedChangesFooter`:

```tsx
const form = useForm<z.input<typeof healthCheckZodModel>, unknown, z.output<typeof healthCheckZodModel>>({
    resolver: zodResolver(healthCheckZodModel),
    defaultValues: getHealthCheckDefaults(app),
    disabled: readonly,
});
const save = useApiForm(appContracts.saveHealthCheck, { form, input: (values) => ({ params: { appId: app.id }, body: values }) });

return (
    <SettingsFormCard
        title="Health Check settings"
        description="…"
        form={form}
        mutation={save}
        saved="Health Checks saved"
        editable={!readonly}
    >
        <SwitchFormField control={form.control} name="enabled" label="Enable Health Check" />
    </SettingsFormCard>
);
```

### Form dialog

```tsx
const [open, setOpen] = useState(false);
const form = useForm<ContainerRegistryConnectionEditModel>({
    resolver: zodResolver(containerRegistryConnectionEditZodModel),
    defaultValues: toValues(connection),
});
const save = useApiForm(appContracts.saveRegistryConnection, {
    form,
    input: (values) => ({ body: values }),
    onSuccess: () => {
        toast.success("Registry connection saved");
        setOpen(false);
    },
});

return (
    <ActionFormDialog
        open={open}
        onOpenChange={setOpen}
        size="sm"
        form={form}
        mutation={save}
        className="contents"
        trigger={children}
        title="Add registry"
    >
        <DialogBody className="space-y-4">
            <InputFormField control={form.control} name="name" label="Name" />
        </DialogBody>
        <DialogFormFooter onCancel={() => setOpen(false)} />
    </ActionFormDialog>
);
```

- `ActionForm` is the bare `<Form>` + `<form>` used by both components above; use it directly for inline forms.
- Field wrappers in `src/web/components/custom/`: `InputFormField`, `NumberFormField`, `SelectFormField`, `CheckboxFormField`, `SwitchFormField`, `LabeledFormField` (custom `render`).

## Calling the API from handlers

### `useApiMutation(contract, { announce, onSuccess, problems })`

Invalidates what the contract's `invalidates` lists and shows a problem as a toast. For a one-click action, make the mutation with `{ problems: "caller" }` and wrap the call in `Toast.fromMutation(run, successMessage?, loadingMessage?, { action? })`, which shows loading, success, and the problem's words, and resolves to the data or `undefined` after a problem. `action(result)` adds a next step to the success toast, such as Deploy.

```tsx
const deleteKey = useApiMutation(appContracts.deleteApiKey, { problems: "caller" });
const removed = await Toast.fromMutation(() => deleteKey.mutateAsync({ params: { apiKeyId } }), "API key deleted");
```

`Actions.reported(call)` inside `Actions.handle(operation)` shows a problem once as a toast and stops the operation:

```tsx
void Actions.handle(async () => {
    const key = await Actions.reported(ensureKey.mutateAsync({ params: { appId } }));
    setKeyState({ status: "ready", key });
});
```

`useActionQuery(query, errorMessage)` (`{ state, value, refresh }`) runs a read the same way.

## Zustand stores

All in `src/web/lib/states/zustand.states.ts`.

| Store | Purpose |
|-------|---------|
| `useConfirmDialog` / `useInputDialog` | One promise-based store: `openConfirmDialog(props)` → `boolean`, `openInputDialog(props)` → `string \| undefined` |
| `useDialog` | Generic dialog: `openDialog(content, { width?, maxWidth?, maxHeight? })` → `Promise<unknown>` |
| `useBreadcrumbs` | Breadcrumbs; set via `<BreadcrumbSetter items={[...]} />` |
| `useAppStatus` | Live App status map, fed by `AppLiveStatusProvider` (`EventSource("/api/deployment-status")`) |
| `useDeploymentActivity` | Recent deployment activity |
| `useCommandPalette` | Command palette open state |

Select slices (`useDialog((state) => state.openDialog)`); outside React read a store with its `getState()`, such as `useDialog.getState()`.

## Data tables

`SimpleDataTable` (`src/web/components/custom/simple-data-table.tsx`). Columns are tuples `[accessorKey, header, visibleByDefault, renderCell?]`:

```tsx
<SimpleDataTable
    tableIdentifier="users"
    emptyTitle="No users yet"
    columns={[
        ["email", "Email", true],
        ["createdAt", "Created", true, (item) => formatDateTime(item.createdAt)],
    ]}
    data={users}
    toolbar={inviteButton}
    actionCol={(item) => <UserActions user={item} />}
/>
```

Props: `toolbar`, `tableIdentifier`, `hideSearchBar`, `showSelectCheckbox`, `onItemClick`, `onItemClickLink`, `actionCol`, `onRowSelectionUpdate`, `columnFilters`, `emptyTitle`, `emptyDescription`.

- Search shows only above eight rows, when rows exceed a page, or while filtered; pagination only when rows exceed a page.
- `localStorage` keeps sorting, column visibility, page size; `sessionStorage` keeps search and page index. The key is `tableIdentifier`, else the pathname.

## Dialogs

### `useDialog` + `useDialogContext`

```tsx
const openDialog = useDialog((state) => state.openDialog);
await openDialog(<CreateApiKeyDialog onCreated={…} />, { maxWidth: "480px" });
```

`GenericDialog` renders the content inside `DialogContent` and provides `useDialogContext()`:

```tsx
export function PublicDeployKeyDialog({ publicKey }: { publicKey: string }) {
    const { closeDialog } = useDialogContext();
    return (
        <>
            <DialogHeader>
                <DialogTitle>Public deploy key</DialogTitle>
                <DialogDescription>Add this public key as a deploy key in your Git provider.</DialogDescription>
            </DialogHeader>
            <DialogBody>…</DialogBody>
            <DialogFooter>
                <CopyButton value={publicKey} label="public deploy key" />
                <Button type="button" onClick={() => closeDialog(true)}>Close</Button>
            </DialogFooter>
        </>
    );
}
```

### Confirm and input prompts

```tsx
const { openConfirmDialog } = useConfirmDialog();
const confirmed = await openConfirmDialog({
    title: "Delete App?",
    description: "This can't be undone.",
    okButton: "Delete",
    destructive: true,
});
```

`openInputDialog` adds `inputValue`, `inputType`, `placeholder`, `fieldName`, `maxLength`, `pattern`, and `confirmationValue` (typed-name confirmation).

## Real-time UI

- **App status**: `AppLiveStatusProvider` (mounted in the root layout) streams into `useAppStatus` and `useDeploymentActivity`. Draw status with `AppStatusIndicator`.
- **Backup status**: `useBackupStatusStream(initialRows)` over `EventSource("/api/backup-status")`.
- **Logs**: `useReplicaLogStream({ namespace, podName, buildJobName, lineCount })` POSTs to `/api/replica-logs` through `TextStream` and parses frames with `readSseData`. Custom streams follow the same shape and call `stream.stop()` in effect cleanup.
- **Live refresh**: `useLiveRefresh("compute" | "stack" | "app", id)` refreshes the route on `liveChangesSocket` events instead of polling.
- **Terminal**: `replicaTerminalSocket` from `src/web/lib/sockets/sockets.ts` (Socket.IO `/replica-terminal`); remove listeners and emit `closeTerminal` on cleanup. Server terminals use `serverTerminalSocket` (`/server-terminal`) from the same file.

## Common components

| Component | Location | Use for |
|-----------|----------|---------|
| `PageShell`, `PageHeader`, `PageSection` | `custom/page-header.tsx` | Page frame, header, titled groups |
| `CenteredPage` | `custom/centered-page.tsx` | Sidebar-less standalone pages |
| `SettingsFormCard` | `custom/settings-form-card.tsx` | Settings form with dirty-only save |
| `ActionFormDialog`, `ActionForm` | `custom/action-form-dialog.tsx`, `custom/action-form.tsx` | Form dialogs and inline forms |
| `SubmitButton` | `custom/submit-button.tsx` | Submit with pending spinner |
| `CollectionCard` | `custom/collection-card.tsx` | Card owning one list, collapses when empty |
| `EmptyState` | `custom/empty-state.tsx` | Empty surfaces |
| `CopyButton` | `custom/copy-button.tsx` | Copy a value with in-place confirmation |
| `CopyInputField` | `custom/copy-input-field.tsx` | Read-only input with copy |
| `Kpi` | `custom/kpi.tsx` | Stat label and value |
| `MultiStateProgress` | `custom/multi-state-progress.tsx` | Segmented progress bars |
| `BreadcrumbSetter` | `components/breadcrumbs-setter.tsx` | Set breadcrumbs from server pages |
| `StatusBadge`, `Surface`, `ListRow`, `HelpHint` | `ui/` | Status pill, inner panel, list row, label hint |
