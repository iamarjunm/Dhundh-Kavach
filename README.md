# Dhundh Kavach

Fog pile-up early warning between phones. When one vehicle brakes hard or crashes,
every vehicle behind it on the same carriageway hears a spoken warning in about a
second. No extra hardware: only the phone's own motion sensor and GPS.

At 80 km/h a car covers 22 metres per second. In thick fog a driver may see 50
metres ahead, about two seconds. A warning at 500 metres gives about 22 seconds.

## Repository layout

| Path | What it is |
| --- | --- |
| `backend/src/` | WebSocket handler and hazard logic |
| `backend/scripts/` | Build-time Polly voice clip generation |
| `infra/template.yaml` | The whole backend as CloudFormation |
| `voice/` | 40 pre-generated clips, committed on purpose |

## Architecture

```
phone  --wss-->  API Gateway (WebSocket)  -->  Lambda  -->  Redis   (positions, geo search)
                                                        \-> DynamoDB (hazards, connections)
       <--wss--  push to vehicles behind  <--------------/
```

Two stores, each doing what it is good at:

- **Redis** holds vehicle positions. They are ephemeral, high-write and need radius
  queries. `GEOSEARCH BYRADIUS` answers "who is within 1 km" directly, with no cell
  partitioning and therefore no cell-boundary bugs.
- **DynamoDB** holds hazards and connections, which must survive and expire by TTL.

Cells of about 1.1 km are still used, but only for hazard storage, per-cell speed
baselines and the cascade cap.

### Critical path

Alert first, persist after. The recipient list does not depend on the database
write, so the warning goes out while the write is still in flight.

A cold Lambda costs 300-800 ms, far more than any network tuning wins back, so a
scheduled ping keeps the container warm.

## Safety rules in the code

These are the ones that stop the system causing the harm it exists to prevent.

| Rule | Why |
| --- | --- |
| Reaction suppression | A car braking *because* it was warned must not be reported as a new hazard, or the system manufactures a cascade |
| Cascade cap | At most 3 new hazards per cell per 30 s |
| Directional speed baseline | A hazard is an anomaly against that cell's own median speed, per heading quadrant. Toll plazas and congestion stay silent |
| 25 m same-vehicle rule | Covers self-alerting, the passenger's second phone, and the two-phones-in-one-car confirmation hole |
| Stable heading | Median over recent fixes, so one bad GPS sample cannot flip which carriageway we think a vehicle is on |
| Already-passed suppression | Once a hazard is behind you, you stop being warned about it |
| Calm wording | Every clip asks for gradual slowing and never says "brake". A panic stop in fog is itself a pile-up risk |

## Deploying

```sh
aws login --profile dhundh

cd backend && npm install
rm -rf build && mkdir build && cp src/*.mjs build/ && cp package.json build/
cd build && npm install --omit=dev

cd ../../infra
aws cloudformation package --template-file template.yaml \
  --s3-bucket <deploy-bucket> --output-template-file packaged.yaml
aws cloudformation deploy --template-file packaged.yaml \
  --stack-name dhundh-kavach --capabilities CAPABILITY_IAM CAPABILITY_AUTO_EXPAND
```

Removing everything afterwards:

```sh
aws cloudformation delete-stack --stack-name dhundh-kavach
```

## Voice clips

Generated once, committed, precached by the service worker. Polly is never called
on the warning path.

```sh
node backend/scripts/generate-voice.mjs --out voice
```

40 clips: 4 hazard families x 5 distance buckets x 2 languages, 748 KB total.

## Region

Deployed to `ap-southeast-2`. The account is restricted to that region by an
organisation policy, so Mumbai is not available. This adds roughly 160 ms to the
round trip from India. In production this runs in `ap-south-1`.

## Honest limits

- Helps only vehicles running the app. It adds to careful driving; it does not
  replace it.
- A web app needs the screen on. Background operation needs a native wrapper.
- Detection thresholds are tuned on a handful of phones and need real road testing.
- Session ids persist per device, so traffic is pseudonymous rather than anonymous.
