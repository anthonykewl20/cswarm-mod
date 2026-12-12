// v0.1.17 fixtures: a Laravel-shaped PHP monolith (service + PHPUnit test) of a given byte size,
// shaped like the mightybox SiteHealthService (#4150 / #4151): three named methods in the middle of
// ~95 realistic siblings, so the measured whole-file size is far over the 46,848-token turn-1 cap.

const HEADER = `<?php

namespace App\\Services;

use App\\Models\\Site;
use App\\Models\\SiteHealthProbe;
use Illuminate\\Support\\Carbon;
use Illuminate\\Support\\Collection;

class SiteHealthService
{
    public const HEALTHY = 'healthy';
    public const DEGRADED = 'degraded';
    public const DOWN = 'down';
    public const CONFIRM_ROUNDS = 2;

    private array $cache = [];

`

function sibling(index: number): string {
  const name = `collectSignal${String(index).padStart(3, '0')}`
  return `    /**
     * Collects health signal #${index} for a site and normalises it into a score in 0..100.
     * Siblings of this method share the same shape; only the weights differ.
     */
    public function ${name}(Site $site, array $probes): array
    {
        $weight = ${(index % 7) + 1};
        $samples = [];
        foreach ($probes as $probe) {
            if (!isset($probe['status'], $probe['latency_ms'])) {
                continue;
            }
            $latency = (int) $probe['latency_ms'];
            $ok = $probe['status'] === 'ok';
            $samples[] = [
                'ok' => $ok,
                'latency' => $latency,
                'score' => $ok ? max(0, 100 - intdiv($latency, 10 * $weight)) : 0,
            ];
        }
        if ($samples === []) {
            return ['signal' => '${name}', 'score' => null, 'samples' => 0];
        }
        $total = array_sum(array_column($samples, 'score'));
        $average = intdiv($total, count($samples));
        $this->cache[$site->id]['${name}'] = $average;
        return [
            'signal' => '${name}',
            'score' => $average,
            'samples' => count($samples),
            'weight' => $weight,
        ];
    }

`
}

const TARGETS = `    /**
     * The application health of a site from its recent probe rounds (#4150: a single failed round
     * must not flip a healthy site to down; only consecutiveProbeRounds() confirmed failures do).
     */
    public function computeApplicationHealth(Site $site, array $rounds): string
    {
        if ($rounds === []) {
            return self::HEALTHY;
        }
        $last = end($rounds);
        if ($last['status'] !== 'ok') {
            return self::DOWN;
        }
        return self::HEALTHY;
    }

    /**
     * The apex (root domain) variant of computeApplicationHealth().
     */
    public function computeApexApplicationHealth(Site $site, array $rounds): string
    {
        if ($rounds === []) {
            return self::HEALTHY;
        }
        $last = end($rounds);
        if ($last['status'] !== 'ok') {
            return self::DOWN;
        }
        return self::HEALTHY;
    }

    /**
     * How many of the most recent rounds failed in a row (0 when the latest round is ok).
     */
    public function consecutiveProbeRounds(array $rounds): int
    {
        $count = 0;
        for ($i = count($rounds) - 1; $i >= 0; $i--) {
            if ($rounds[$i]['status'] === 'ok') {
                break;
            }
            $count++;
        }
        return $count;
    }

`

/** A SiteHealthService.php of at least `minBytes` bytes with the three #4150 methods in the middle. */
export function phpServiceMonolith(minBytes: number): string {
  const parts = [HEADER]
  let bytes = HEADER.length
  let index = 1
  let placed = false
  while (bytes < minBytes || !placed) {
    if (!placed && bytes >= minBytes / 2) {
      parts.push(TARGETS)
      bytes += TARGETS.length
      placed = true
      continue
    }
    const body = sibling(index++)
    parts.push(body)
    bytes += body.length
  }
  parts.push('}\n')
  return parts.join('')
}

function testMethod(index: number, subject: string): string {
  return `    public function test_${subject}_signal_${String(index).padStart(3, '0')}_scores_ok_probes(): void
    {
        $service = new SiteHealthService();
        $site = new Site(['id' => ${index}]);
        $probes = [
            ['status' => 'ok', 'latency_ms' => ${10 + (index % 50)}],
            ['status' => 'ok', 'latency_ms' => ${20 + (index % 40)}],
            ['status' => 'fail', 'latency_ms' => 900],
        ];
        $result = $service->collectSignal${String((index % 90) + 1).padStart(3, '0')}($site, $probes);
        $this->assertSame(3, $result['samples']);
        $this->assertNotNull($result['score']);
        $this->assertGreaterThanOrEqual(0, $result['score']);
        $this->assertLessThanOrEqual(100, $result['score']);
    }

`
}

/** A PHPUnit *Test.php of at least `minBytes` bytes (namespace Tests\\Unit\\Services). */
export function phpTestMonolith(minBytes: number, className = 'SiteHealthServiceTest', subject = 'service'): string {
  const head = `<?php

namespace Tests\\Unit\\Services;

use App\\Models\\Site;
use App\\Services\\SiteHealthService;
use PHPUnit\\Framework\\TestCase;

class ${className} extends TestCase
{
`
  const parts = [head]
  let bytes = head.length
  for (let index = 1; bytes < minBytes; index++) {
    const body = testMethod(index, subject)
    parts.push(body)
    bytes += body.length
  }
  parts.push('}\n')
  return parts.join('')
}

/** 1-based line of the first line containing `needle`. */
export function lineOf(text: string, needle: string): number {
  const at = text.indexOf(needle)
  if (at < 0) throw new Error(`${needle} not found`)
  return text.slice(0, at).split('\n').length
}
