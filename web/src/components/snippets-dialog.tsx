import type { VirtualApi } from '@deeproute/shared';
import { useRouterData } from '@/components/router-data';
import { CopyButton } from '@/components/shared';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { resolvePublicOrigin } from '@/lib/api';

function buildSnippets(vapi: VirtualApi, key: string, origin: string) {
  const baseUrl = `${origin}/v1`;
  const claudeBaseUrl = origin;
  const auth = ` \\\n  -H "Authorization: Bearer ${key}"`;
  return {
    curl: `curl ${baseUrl}/chat/completions \\
  -H "Content-Type: application/json"${auth} \\
  -d '{
    "model": "gpt-5.3-codex",
    "messages": [{ "role": "user", "content": "Hello" }]
  }'`,
    claudeCode: `# Point Claude Code at DeepRoute — API key selects "${vapi.name}"
export ANTHROPIC_BASE_URL="${claudeBaseUrl}"
export ANTHROPIC_AUTH_TOKEN="${key}"

claude`,
    codexCli: `# Point Codex / OpenAI Responses clients at DeepRoute — API key selects "${vapi.name}"
export OPENAI_BASE_URL="${baseUrl}"
export OPENAI_API_KEY="${key}"

curl ${baseUrl}/responses \\
  -H "Content-Type: application/json"${auth} \\
  -d '{
    "model": "gpt-5.3-codex",
    "input": "Hello from DeepRoute"
  }'`,
    typescript: `import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: '${baseUrl}',
  apiKey: '${key}', // selects "${vapi.name}"
});

const stream = await client.chat.completions.create({
  model: 'gpt-5.3-codex',
  messages: [{ role: 'user', content: 'Hello' }],
  stream: true,
});

for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta?.content ?? '');
}`,
    python: `from openai import OpenAI

client = OpenAI(
    base_url="${baseUrl}",
    api_key="${key}",  # selects "${vapi.name}"
)

reply = client.chat.completions.create(
    model="gpt-5.3-codex",
    messages=[{"role": "user", "content": "Hello"}],
)
print(reply.choices[0].message.content)`,
  };
}

const LABELS = {
  curl: 'curl',
  claudeCode: 'Claude Code',
  codexCli: 'Codex / Responses',
  typescript: 'OpenAI SDK (TS)',
  python: 'OpenAI SDK (Python)',
};

export function SnippetsDialog({ vapi, onClose }: { vapi: VirtualApi; onClose: () => void }) {
  const { health } = useRouterData();
  const origin = resolvePublicOrigin(health.data);
  const real = buildSnippets(vapi, vapi.apiKey, origin);
  const shown = buildSnippets(vapi, `${vapi.apiKey.slice(0, 6)}••••${vapi.apiKey.slice(-4)}`, origin);
  const kinds = Object.keys(LABELS) as Array<keyof typeof LABELS>;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Call {vapi.name}</DialogTitle>
          <DialogDescription>
            All Virtual APIs use the shared <code className="font-mono text-xs">/v1</code> endpoint; this
            key selects {vapi.name}. The key is masked below — copying includes the full key.
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <Tabs defaultValue="curl">
            <TabsList className="max-w-full overflow-x-auto">
              {kinds.map((k) => (
                <TabsTrigger key={k} value={k}>
                  {LABELS[k]}
                </TabsTrigger>
              ))}
            </TabsList>
            {kinds.map((k) => (
              <TabsContent key={k} value={k} className="mt-3">
                <pre className="overflow-x-auto rounded-lg border bg-background p-4 font-mono text-xs leading-relaxed">
                  {shown[k]}
                </pre>
                <CopyButton text={real[k]} label={`Copy ${LABELS[k]}`} variant="default" className="mt-3">
                  Copy {k === 'curl' ? 'command' : 'code'}
                </CopyButton>
              </TabsContent>
            ))}
          </Tabs>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
