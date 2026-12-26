import { PageHeader } from '@/components/shared';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useHashRoute } from '@/hooks/use-hash-route';
import { RequestLogs } from '@/pages/logs';
import { Playground } from '@/pages/playground';

export default function TrafficPage() {
  const { path, params } = useHashRoute();
  const tab = path === 'logs' ? 'logs' : 'playground';
  return (
    <>
      <PageHeader
        title="Playground & logs"
        description="Send test requests and see which account, model and IP served each one."
      />
      <Tabs value={tab} onValueChange={(v) => (window.location.hash = `#/${v}`)} className="grid gap-5">
        <TabsList>
          <TabsTrigger value="playground">Routing playground</TabsTrigger>
          <TabsTrigger value="logs">Request logs</TabsTrigger>
        </TabsList>
        {/* Both stay mounted so replies keep streaming while you check the logs. */}
        <TabsContent value="playground" forceMount hidden={tab !== 'playground'}>
          <Playground initialSlug={params.get('route')} />
        </TabsContent>
        <TabsContent value="logs" forceMount hidden={tab !== 'logs'}>
          <RequestLogs active={tab === 'logs'} />
        </TabsContent>
      </Tabs>
    </>
  );
}
