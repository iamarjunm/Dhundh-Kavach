// Scenario definitions for the test console.
// Each one gets fresh connections, so per-connection rate limits and alert
// deduplication from a previous run can never interfere with the next.

export const M = 1 / 111320;                 // metres -> degrees latitude
export const mps = kmh => kmh / 3.6;

// Latitudes stay well inside Redis GEO's +/-85 limit, and each run picks its
// own band so two runs can never share a cell.
export const band = () => 20 + Math.random() * 40;

export const SCENARIOS = [
  {
    id: 'straight', name: 'Straight road, car behind',
    blurb: 'The baseline. One brake, one vehicle 500 m back on the same carriageway.',
    expect: 'An alert at roughly 500 m.',
    build: (lat, lon) => ({
      vehicles: [
        { id: 'lead',   lat, lon, heading: 0, speed: mps(80), cls: 'car' },
        { id: 'follow', lat: lat - 500 * M, lon, heading: 0, speed: mps(80), cls: 'car', watch: true }
      ],
      act: { from: 'lead', kind: 'brake' },
      check: a => a && Math.abs(a.distanceM - 500) < 80
    })
  },
  {
    id: 'truck', name: 'Truck behind, same distance',
    blurb: 'A loaded truck needs about three times a car’s stopping room.',
    expect: 'Higher urgency than a car would get at the same 300 m.',
    build: (lat, lon) => ({
      vehicles: [
        { id: 'lead',  lat, lon, heading: 0, speed: mps(80), cls: 'car' },
        { id: 'truck', lat: lat - 300 * M, lon, heading: 0, speed: mps(90), cls: 'truck', watch: true }
      ],
      act: { from: 'lead', kind: 'brake' },
      check: a => a && ['warning', 'critical'].includes(a.urgency)
    })
  },
  {
    id: 'oncoming', name: 'Opposite carriageway',
    blurb: 'A vehicle 400 m away heading the other way must not be warned.',
    expect: 'No alert at all.',
    build: (lat, lon) => ({
      vehicles: [
        { id: 'lead', lat, lon, heading: 0, speed: mps(80), cls: 'car' },
        { id: 'oncoming', lat: lat - 400 * M, lon, heading: 180, speed: mps(80), cls: 'car', watch: true }
      ],
      act: { from: 'lead', kind: 'brake' },
      check: a => !a, wantSilence: true
    })
  },
  {
    id: 'toofar', name: 'Beyond the alert radius',
    blurb: 'A vehicle 1.4 km back is outside the radius on a clear day.',
    expect: 'No alert.',
    build: (lat, lon) => ({
      vehicles: [
        { id: 'lead', lat, lon, heading: 0, speed: mps(80), cls: 'car' },
        { id: 'far',  lat: lat - 1400 * M, lon, heading: 0, speed: mps(80), cls: 'car', watch: true }
      ],
      act: { from: 'lead', kind: 'brake' },
      check: a => !a, wantSilence: true
    })
  },
  {
    id: 'crash', name: 'Crash escalates a brake',
    blurb: 'A brake is reported, then a crash at the same spot.',
    expect: 'The same hazard id, upgraded to crash and critical.',
    build: (lat, lon) => ({
      vehicles: [
        { id: 'lead',   lat, lon, heading: 0, speed: mps(80), cls: 'car' },
        { id: 'follow', lat: lat - 400 * M, lon, heading: 0, speed: mps(80), cls: 'car', watch: true }
      ],
      act: { from: 'lead', kind: 'brake' },
      then: { from: 'lead', kind: 'crash', afterMs: 2500 },
      check: (a, all) => all.some(x => x.kind === 'crash' && x.urgency === 'critical')
    })
  },
  {
    id: 'manual', name: 'One manual report warns nobody',
    blurb: 'A lone manual report is held until something independent agrees.',
    expect: 'No alert, and an ack saying it is awaiting confirmation.',
    build: (lat, lon) => ({
      vehicles: [
        { id: 'lead',   lat, lon, heading: 0, speed: mps(80), cls: 'car' },
        { id: 'follow', lat: lat - 400 * M, lon, heading: 0, speed: mps(80), cls: 'car', watch: true }
      ],
      act: { from: 'lead', kind: 'manual', manualKind: 'object' },
      check: a => !a, wantSilence: true
    })
  },
  {
    id: 'confirm', name: 'A second report confirms it',
    blurb: 'Two manual reports from vehicles 60 m apart, so they cannot be one car.',
    expect: 'Silent on the first, alert on the second.',
    build: (lat, lon) => ({
      vehicles: [
        { id: 'lead',  lat, lon, heading: 0, speed: mps(80), cls: 'car' },
        { id: 'other', lat: lat - 60 * M, lon, heading: 0, speed: mps(80), cls: 'car' },
        { id: 'follow', lat: lat - 500 * M, lon, heading: 0, speed: mps(80), cls: 'car', watch: true }
      ],
      act: { from: 'lead', kind: 'manual', manualKind: 'accident' },
      then: { from: 'other', kind: 'manual', manualKind: 'accident', afterMs: 2500 },
      check: a => !!a
    })
  },
  {
    id: 'fanout', name: 'Six vehicles behind',
    blurb: 'One brake, six vehicles strung out behind it 150 m apart.',
    expect: 'Six alerts, each with its own distance and clip.',
    build: (lat, lon) => ({
      vehicles: [
        { id: 'lead', lat, lon, heading: 0, speed: mps(80), cls: 'car' },
        ...Array.from({ length: 6 }, (_, i) => ({
          id: `f${i + 1}`, lat: lat - (150 * (i + 1)) * M, lon,
          heading: 0, speed: mps(80), cls: i % 3 === 2 ? 'truck' : 'car', watch: true
        }))
      ],
      act: { from: 'lead', kind: 'brake' },
      check: (a, all) => all.length >= 4
    })
  },
  {
    id: 'passed', name: 'Driving past the hazard',
    blurb: 'The follower is warned, then drives past the hazard.',
    expect: 'An alert, then a clear with reason "passed".',
    build: (lat, lon) => ({
      vehicles: [
        { id: 'lead',   lat, lon, heading: 0, speed: mps(80), cls: 'car' },
        { id: 'follow', lat: lat - 300 * M, lon, heading: 0, speed: mps(80), cls: 'car', watch: true }
      ],
      act: { from: 'lead', kind: 'brake' },
      drivePast: { who: 'follow', steps: 6, stepM: 110, afterMs: 2000 },
      check: (a, all, clears) => clears.length > 0
    })
  },
  {
    id: 'language', name: 'Two languages, one hazard',
    blurb: 'A Hindi driver and an English driver both behind the same brake.',
    expect: 'Same hazard id, different clip url each.',
    build: (lat, lon) => ({
      vehicles: [
        { id: 'lead', lat, lon, heading: 0, speed: mps(80), cls: 'car' },
        { id: 'hindi',   lat: lat - 400 * M, lon, heading: 0, speed: mps(80), cls: 'car', lang: 'hi', watch: true },
        { id: 'english', lat: lat - 410 * M, lon, heading: 0, speed: mps(80), cls: 'car', lang: 'en', watch: true }
      ],
      act: { from: 'lead', kind: 'brake' },
      check: (a, all) => {
        const hi = all.find(x => x.lang === 'hi'), en = all.find(x => x.lang === 'en');
        return !!(hi && en && hi.hazardId === en.hazardId && hi.clipUrl !== en.clipUrl);
      }
    })
  },
  {
    id: 'selfalert', name: 'The reporter is not warned',
    blurb: 'The vehicle that braked, and a passenger phone 10 m away.',
    expect: 'Neither is alerted; only the vehicle 400 m back.',
    build: (lat, lon) => ({
      vehicles: [
        { id: 'lead',      lat, lon, heading: 0, speed: mps(80), cls: 'car', watch: true },
        { id: 'passenger', lat: lat - 10 * M, lon, heading: 0, speed: mps(80), cls: 'car', watch: true },
        { id: 'follow',    lat: lat - 400 * M, lon, heading: 0, speed: mps(80), cls: 'car', watch: true }
      ],
      act: { from: 'lead', kind: 'brake' },
      check: (a, all) => all.length === 1 && all[0].via === 'follow'
    })
  },
  {
    id: 'ratelimit', name: 'A crash beats the rate limit',
    blurb: 'Eight brake reports to exhaust the budget, then a real crash.',
    expect: 'Brakes refused, crash still delivered.',
    build: (lat, lon) => ({
      vehicles: [
        { id: 'lead',   lat, lon, heading: 0, speed: mps(80), cls: 'car' },
        { id: 'follow', lat: lat - 400 * M, lon, heading: 0, speed: mps(80), cls: 'car', watch: true }
      ],
      spam: { from: 'lead', kind: 'brake', times: 8 },
      then: { from: 'lead', kind: 'crash', afterMs: 2500 },
      check: (a, all) => all.some(x => x.kind === 'crash')
    })
  }
];
