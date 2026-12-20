# Third-party notices

Everything below is used under a licence that permits it. Code written for this
project is the team's own.

## Runtime dependencies

| Component | Licence | Used for |
| --- | --- | --- |
| [ioredis](https://github.com/redis/ioredis) | MIT | Redis client in the Lambda |
| [AWS SDK for JavaScript v3](https://github.com/aws/aws-sdk-js-v3) | Apache-2.0 | DynamoDB, API Gateway Management, Polly. Provided by the Lambda runtime |

## Data sources

| Source | Licence / terms | Used for |
| --- | --- | --- |
| [Open-Meteo](https://open-meteo.com) | CC BY 4.0, free for non-commercial use, no API key | Visibility, temperature, dew point, humidity and wind per road cell |
| [Indian Roads Congress IRC:73-2023](https://law.resource.org/pub/in/bis/irc/irc.gov.in.131.2022.pdf) | Published standard, cited not redistributed | Curve radii, superelevation limits and design speeds used in the road geometry model |
| India Meteorological Department fog categories | Published definitions, cited not redistributed | Visibility thresholds for fog severity |

## Generated audio

The 44 voice clips in `voice/` were generated with Amazon Polly (voice Kajal,
neural engine) by `backend/scripts/generate-voice.mjs` and are committed so the
app never calls a speech service while warning a driver.

## If the map is added

The control-room map is not built yet. When it is, any tiles derived from
OpenStreetMap carry the Open Database Licence, which **requires** visible
attribution. The map must display:

> © OpenStreetMap contributors

This is a licence condition, not a courtesy.

## AI tools

Claude Code (Anthropic) was used while building this project, as the hackathon
rules ask entrants to disclose.
