import { IconAlertTriangleFilled, IconBoxFilled, IconInfoCircleFilled } from "@tabler/icons-react";
import { useState } from "react";
import EmptyState from "@/web/components/custom/empty-state";
import { Kpi, KpiUnit } from "@/web/components/custom/kpi";
import { PageSection } from "@/web/components/custom/page-header";
import { Alert, AlertDescription, AlertTitle } from "@/web/components/ui/alert";
import { Button } from "@/web/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/web/components/ui/card";
import { Checkbox } from "@/web/components/ui/checkbox";
import { Input } from "@/web/components/ui/input";
import { Kbd } from "@/web/components/ui/kbd";
import { Label } from "@/web/components/ui/label";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { Progress, type ProgressTone } from "@/web/components/ui/progress";
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";
import { Skeleton, SkeletonRows } from "@/web/components/ui/skeleton";
import { Spinner } from "@/web/components/ui/spinner";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { Surface } from "@/web/components/ui/surface";
import { Switch } from "@/web/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/web/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/web/components/ui/tabs";
import { Textarea } from "@/web/components/ui/textarea";

const BUTTON_VARIANTS = ["default", "brand", "destructive", "outline", "secondary", "ghost", "link"] as const;
const BADGE_TONES = ["neutral", "outline", "info", "warning", "success", "destructive"] as const;
const PROGRESS: { tone: ProgressTone; value: number }[] = [
    { tone: "neutral", value: 64 },
    { tone: "success", value: 100 },
    { tone: "warning", value: 82 },
    { tone: "danger", value: 97 },
];
const ROWS = [
    { name: "web", project: "Storefront", status: "Running" },
    { name: "api", project: "Checkout", status: "Stopped" },
];

export function ButtonsSection() {
    return (
        <PageSection title="Button" description="Each variant, then disabled, loading and focused, and keycaps.">
            <div className="flex flex-wrap items-center gap-2">
                {BUTTON_VARIANTS.map((variant) => (
                    <Button key={variant} variant={variant}>
                        {variant}
                    </Button>
                ))}
            </div>
            <div className="flex flex-wrap items-center gap-2">
                <Button size="sm">Small</Button>
                <Button size="lg">Large</Button>
                <Button disabled>Disabled</Button>
                <Button disabled>
                    <Spinner />
                    Saving
                </Button>
                <Button variant="outline">Focused</Button>
            </div>
            <div className="flex flex-wrap items-center gap-6 text-copy-13 text-muted-foreground">
                <Kbd>⌘K</Kbd>
                <span className="flex items-center gap-1">
                    <Kbd>G</Kbd>
                    then
                    <Kbd>P</Kbd>
                </span>
            </div>
        </PageSection>
    );
}

export function FieldsSection() {
    return (
        <PageSection title="Fields" description="Empty, filled, read-only, disabled and invalid.">
            <div className="grid gap-4 md:grid-cols-2">
                <div className="space-y-2">
                    <Label htmlFor="gallery-empty">Empty</Label>
                    <Input id="gallery-empty" placeholder="my-app" />
                </div>
                <div className="space-y-2">
                    <Label htmlFor="gallery-filled">Filled</Label>
                    <Input id="gallery-filled" defaultValue="nginx:1.29" />
                </div>
                <div className="space-y-2">
                    <Label htmlFor="gallery-read-only">Read-only</Label>
                    <Input id="gallery-read-only" readOnly value="https://web.apps.fastploy.test" />
                </div>
                <div className="space-y-2">
                    <Label htmlFor="gallery-disabled">Disabled</Label>
                    <Input id="gallery-disabled" disabled defaultValue="Managed by Fastploy" />
                </div>
                <div className="space-y-2">
                    <Label htmlFor="gallery-invalid">Invalid</Label>
                    <Input
                        id="gallery-invalid"
                        aria-invalid
                        aria-describedby="gallery-invalid-error"
                        defaultValue="80a"
                    />
                    <p id="gallery-invalid-error" className="text-copy-13 text-danger">
                        Enter a port from 1 to 65535.
                    </p>
                </div>
                <div className="space-y-2">
                    <Label htmlFor="gallery-notes">Text area</Label>
                    <Textarea id="gallery-notes" defaultValue={"KEY=value\nOTHER=value"} />
                </div>
            </div>
        </PageSection>
    );
}

export function ChoicesSection() {
    const [range, setRange] = useState("1h");
    return (
        <PageSection title="Choices" description="Select, checkbox, switch and segmented control.">
            <div className="flex flex-wrap items-center gap-6">
                <Select defaultValue="separate">
                    <SelectTrigger aria-label="Replica placement" className="w-64">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        <SelectItem value="separate">Prefer separate Servers</SelectItem>
                        <SelectItem value="any">Any Server</SelectItem>
                    </SelectContent>
                </Select>
                <Label className="flex items-center gap-2">
                    <Checkbox defaultChecked /> Checked
                </Label>
                <Label className="flex items-center gap-2">
                    <Checkbox /> Unchecked
                </Label>
                <Label className="flex items-center gap-2">
                    <Checkbox disabled /> Disabled
                </Label>
                <Label className="flex items-center gap-2">
                    <Switch defaultChecked /> On
                </Label>
                <Label className="flex items-center gap-2">
                    <Switch /> Off
                </Label>
                <Label className="flex items-center gap-2">
                    <Switch disabled /> Disabled
                </Label>
            </div>
            <SegmentedControl value={range} onValueChange={setRange} aria-label="Range">
                {["Live", "1h", "24h", "7d"].map((option) => (
                    <SegmentedControlItem key={option} value={option}>
                        {option}
                    </SegmentedControlItem>
                ))}
                <SegmentedControlItem value="30d" disabled>
                    30d
                </SegmentedControlItem>
            </SegmentedControl>
        </PageSection>
    );
}

export function StatusSection() {
    return (
        <PageSection title="Status" description="Badges in every tone, busy, and progress bars.">
            <div className="flex flex-wrap items-center gap-2">
                {BADGE_TONES.map((tone) => (
                    <StatusBadge key={tone} tone={tone}>
                        {tone}
                    </StatusBadge>
                ))}
                <StatusBadge tone="info" busy>
                    Deploying
                </StatusBadge>
            </div>
            <div className="grid gap-3 md:grid-cols-2">
                {PROGRESS.map(({ tone, value }) => (
                    <Progress key={tone} tone={tone} value={value} aria-label={`${tone} ${value}%`} />
                ))}
            </div>
        </PageSection>
    );
}

export function FeedbackSection() {
    return (
        <PageSection title="Feedback" description="Alerts, empty state and loading.">
            <div className="grid gap-4 md:grid-cols-3">
                <Alert>
                    <IconInfoCircleFilled className="size-4" />
                    <AlertTitle>Default</AlertTitle>
                    <AlertDescription>Changes apply on the next deploy.</AlertDescription>
                </Alert>
                <Alert variant="warning">
                    <IconAlertTriangleFilled className="size-4" />
                    <AlertTitle>Warning</AlertTitle>
                    <AlertDescription>The Compute needs attention.</AlertDescription>
                </Alert>
                <Alert variant="destructive">
                    <IconAlertTriangleFilled className="size-4" />
                    <AlertTitle>Error</AlertTitle>
                    <AlertDescription>The image couldn&apos;t be pulled.</AlertDescription>
                </Alert>
            </div>
            <EmptyState
                icon={IconBoxFilled}
                title="No Apps yet"
                description="An App runs your code or image on your Compute."
                action={<Button>Create App</Button>}
                size="sm"
            />
            <div className="grid gap-4 md:grid-cols-2">
                <SkeletonRows label="Loading Apps" />
                <div className="space-y-2">
                    <Skeleton className="h-6 w-48" />
                    <Skeleton className="h-4 w-80 max-w-full" />
                </div>
            </div>
        </PageSection>
    );
}

export function ContainersSection() {
    return (
        <PageSection title="Containers" description="Card, surface, list rows, table, tabs and figures.">
            <div className="grid gap-4 md:grid-cols-2">
                <Card>
                    <CardHeader>
                        <CardTitle>Card title</CardTitle>
                        <CardDescription>A section of a page.</CardDescription>
                    </CardHeader>
                    <CardContent>
                        <Kpi label="Replicas" footer="1 Server">
                            2 <KpiUnit>of 3</KpiUnit>
                        </Kpi>
                    </CardContent>
                </Card>
                <Surface variant="floating" className="p-4 text-copy-14">
                    A floating surface, as a menu or popover is.
                </Surface>
            </div>
            <ListRowGroup>
                {ROWS.map((row) => (
                    <ListRow key={row.name}>
                        <span className="text-label-14">{row.name}</span>
                        <span className="text-copy-13 text-muted-foreground">{row.project}</span>
                        <StatusBadge className="ml-auto" tone={row.status === "Running" ? "success" : "neutral"}>
                            {row.status}
                        </StatusBadge>
                    </ListRow>
                ))}
            </ListRowGroup>
            <Table>
                <TableHeader>
                    <TableRow>
                        <TableHead>App</TableHead>
                        <TableHead>Project</TableHead>
                        <TableHead>Status</TableHead>
                    </TableRow>
                </TableHeader>
                <TableBody>
                    {ROWS.map((row) => (
                        <TableRow key={row.name}>
                            <TableCell>{row.name}</TableCell>
                            <TableCell>{row.project}</TableCell>
                            <TableCell>{row.status}</TableCell>
                        </TableRow>
                    ))}
                </TableBody>
            </Table>
            <Tabs defaultValue="overview">
                <TabsList>
                    <TabsTrigger value="overview">Overview</TabsTrigger>
                    <TabsTrigger value="settings">Settings</TabsTrigger>
                    <TabsTrigger value="disabled" disabled>
                        Disabled
                    </TabsTrigger>
                </TabsList>
                <TabsContent value="overview" className="text-copy-14">
                    The selected tab&apos;s panel.
                </TabsContent>
                <TabsContent value="settings" className="text-copy-14">
                    Settings.
                </TabsContent>
            </Tabs>
        </PageSection>
    );
}
