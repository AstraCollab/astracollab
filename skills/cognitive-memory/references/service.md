# Service Reference

## Overview

The **Cognitive Memory Service** is an HTTP server that provides the `Cogmem` client API. It enables multi-agent, persistent memory with centralized storage.

---

## Running the Service

### Docker Compose (Recommended)

```yaml
# docker-compose.yml
version: "3.8"
services:
  cognitive-memory:
    image: astracollab/cognitive-memory:latest
    ports:
      - "8080:8080"
    environment:
      - DATABASE_URL=postgresql://postgres:password@db:5432/cogmemory
      - API_KEY_PREFIX=m0
      - LOG_LEVEL=info
    depends_on:
      - db
    restart: unless-stopped

  db:
    image: pgvector/pgvector:pg16
    environment:
      - POSTGRES_PASSWORD=password
      - POSTGRES_DB=cogmemory
    volumes:
      - pgdata:/var/lib/postgresql/data
    restart: unless-stopped

volumes:
  pgdata:
```

```bash
docker compose up -d
```

### Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `DATABASE_URL` | PostgreSQL connection string (pgvector required) | Required |
| `API_KEY_PREFIX` | Prefix for generated API keys | `m0` |
| `LOG_LEVEL` | `debug` \| `info` \| `warn` \| `error` | `info` |
| `PORT` | HTTP port | `8080` |
| `MAX_TOTAL_TOKENS` | Default injection budget | `2000` |
| `DEFAULT_RECALL_LIMIT` | Default search limit | `10` |
| `RATE_LIMIT_RPM` | Requests per minute per key | `600` |

---

## Database Schema (PostgreSQL + pgvector)

```sql
-- Enable pgvector
CREATE EXTENSION IF NOT EXISTS vector;

-- Memories
CREATE TABLE memories (
  id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  gist TEXT,
  tier TEXT NOT NULL CHECK (tier IN ('L0','L1','L2','L3')),
  domains TEXT[] DEFAULT '{}',
  access_count INTEGER DEFAULT 0,
  source TEXT CHECK (source IN ('rules','model','api')),
  session_id TEXT,
  project_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  agent_type TEXT,
  library_id TEXT,
  created_at BIGINT NOT NULL,
  last_accessed_at BIGINT NOT NULL,
  embedding VECTOR(384)  -- dimension matches provider
);

CREATE INDEX idx_memories_project_agent ON memories(project_id, agent_id);
CREATE INDEX idx_memories_tier ON memories(tier);
CREATE INDEX idx_memories_embedding ON memories USING hnsw (embedding vector_cosine_ops);

-- Tensions
CREATE TABLE tensions (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('active','latent','resolved')),
  claim_a_source TEXT NOT NULL,
  claim_a_statement TEXT NOT NULL,
  claim_a_timestamp BIGINT NOT NULL,
  claim_b_source TEXT NOT NULL,
  claim_b_statement TEXT NOT NULL,
  claim_b_timestamp BIGINT NOT NULL,
  impact TEXT NOT NULL CHECK (impact IN ('low','medium','critical')),
  actionable_question TEXT NOT NULL,
  resolved_by TEXT,
  pattern TEXT,
  project_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  agent_type TEXT
);

-- Self-model
CREATE TABLE self_model (
  project_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  reliability_score REAL NOT NULL,
  sample_count INTEGER NOT NULL,
  known_failure_patterns TEXT[] DEFAULT '{}',
  recommended_strategies TEXT[] DEFAULT '{}',
  PRIMARY KEY (project_id, agent_id, domain)
);

-- API Keys
CREATE TABLE api_keys (
  key_hash TEXT PRIMARY KEY,
  prefix TEXT NOT NULL,
  project_id TEXT,
  agent_id TEXT,
  scopes TEXT[] NOT NULL,
  created_at BIGINT NOT NULL,
  last_used_at BIGINT,
  revoked_at BIGINT
);

-- Snapshots (for in-process engine sync)
CREATE TABLE snapshots (
  project_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  data JSONB NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (project_id, agent_id, created_at)
);
```

---

## API Endpoints

### Authentication
```
Authorization: Bearer m0-xxx
```

### Memories
| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/memories` | Create memories (learn) |
| GET | `/memories` | List memories (with filters) |
| GET | `/memories/:id` | Get memory by ID |
| PATCH | `/memories/:id` | Update memory |
| DELETE | `/memories/:id` | Delete memory |

### Context
| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/context/build` | Build prompt context |

### Recall
| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/recall/search` | Search memories |

### Turns
| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/turns/learn` | Learn from turn |

### Tensions
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/tensions` | List tensions |
| POST | `/tensions` | Create tension |
| POST | `/tensions/:id/resolve` | Resolve tension |

### Self-Model
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/self-model` | Get self-model |
| POST | `/self-model/record` | Record domain outcome |

### Stats
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/stats` | Get statistics |

### Health
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/health` | Liveness + limits (no auth) |

---

## API Key Management

```bash
# Create key (admin)
curl -X POST https://memory.myorg.com/keys \
  -H "Authorization: Bearer m0-admin-key" \
  -H "Content-Type: application/json" \
  -d '{"projectId": "my-project", "agentId": "coding-agent", "scopes": ["memories:read", "memories:write", "stats:read"]}'

# Response: { "apiKey": "m0-xxx", "keyHash": "..." }
```

**Scopes:** `memories:read`, `memories:write`, `stats:read`, `keys:manage`

---

## Client Usage

```typescript
import { createClient } from "cogmemory";

const memory = createClient({
  apiKey: "m0-xxx",
  baseUrl: "https://memory.myorg.com",
  projectId: "my-project",
  agentId: "coding-agent",
});

// Use resources: memory.memories, memory.context, memory.recall, etc.
```

---

## Scaling Considerations

| Component | Recommendation |
|-----------|----------------|
| **Database** | pgvector with HNSW index, read replicas for recall |
| **API** | Horizontal scaling (stateless), Redis for rate limiting |
| **Embeddings** | Separate embedding service (GPU), cache embeddings |
| **Compaction** | Background worker, not in API request path |
| **Snapshots** | Async write to object storage (S3/GCS) |

---

## Monitoring

```bash
# Health check
curl https://memory.myorg.com/health
# { "ok": true, "service": "cognitive-memory", "version": "0.1.0", "extractor": "rules+model", "limits": {...}, "problems": [] }

# Stats
curl -H "Authorization: Bearer m0-xxx" https://memory.myorg.com/stats
```

**Key metrics:**
- Memory count by tier
- Recall latency (p50, p99)
- Turn processing latency
- Compaction frequency
- Active tensions count
- Weak domains count

---

## Development

```bash
# Local dev with hot reload
npm run dev  # Starts service with tsx watch

# Run tests
npm test

# Build Docker image
docker build -t astracollab/cognitive-memory:dev .
```

---

## TODO: Service Package

The service is not yet published as a separate package. Current status:
- In-process engine: ✅ Published as `cogmemory`
- Service: 🚧 In development (see `packages/cognitive-memory/server/`)

For now, use **in-process engine** for zero-latency local memory.