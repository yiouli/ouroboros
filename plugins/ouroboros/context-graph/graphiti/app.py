"""The Graphiti service of a project's context graph (docs/project-context/design.yaml, "Architecture").

It writes the entities and links that `ob context record` sends, with their embeddings, and answers the hybrid
anchor search that lookups start from. Embeddings come from a local model, so nothing leaves the host for a write or
a search. Extraction from conversations comes with ingestion; until then the language model refuses every call.
"""

import os
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timezone

from fastapi import FastAPI
from fastembed import TextEmbedding
from graphiti_core import Graphiti
from graphiti_core.cross_encoder.client import CrossEncoderClient
from graphiti_core.edges import EntityEdge, create_entity_edge_embeddings
from graphiti_core.embedder.client import EmbedderClient
from graphiti_core.llm_client.client import LLMClient
from graphiti_core.nodes import EntityNode, create_entity_node_embeddings
from graphiti_core.search.search_config_recipes import EDGE_HYBRID_SEARCH_RRF, NODE_HYBRID_SEARCH_RRF
from graphiti_core.search.search_filters import SearchFilters
from graphiti_core.utils.bulk_utils import add_nodes_and_edges_bulk
from pydantic import BaseModel

# Each node and link that ob writes carries a uuid made from its group and its ob id, so writing it again updates it.
ID_SPACE = uuid.UUID("6f1c1a43-0a8e-4c2b-9d0e-5b7f0c3d2e11")


def node_uuid(group: str, ob_id: str) -> str:
    return str(uuid.uuid5(ID_SPACE, f"{group}:{ob_id}"))


# Texts embedded at a time: the model's working memory grows with the batch and is kept for reuse, so a small batch
# keeps the service small, at some cost in speed.
BATCH = 16


class LocalEmbedder(EmbedderClient):
    def __init__(self):
        self.model = TextEmbedding(os.environ.get("OB_EMBEDDING_MODEL", "BAAI/bge-small-en-v1.5"))

    async def create(self, input_data):
        return next(iter(self.model.embed([str(input_data)], batch_size=BATCH))).tolist()

    async def create_batch(self, input_data_list):
        return [v.tolist() for v in self.model.embed(input_data_list, batch_size=BATCH)]


class NoModel(LLMClient):
    async def _generate_response(self, messages, response_model=None, max_tokens=0, model_size=None):
        raise RuntimeError("extraction runs in ob context ingest, not here")


class NoReranker(CrossEncoderClient):
    async def rank(self, query, passages):
        return [(p, 0.0) for p in passages]


graphiti = Graphiti(
    os.environ["OB_GRAPH_BOLT"],
    os.environ.get("OB_GRAPH_USER", "neo4j"),
    os.environ.get("OB_GRAPH_PASSWORD", ""),
    llm_client=NoModel(None),
    embedder=LocalEmbedder(),
    cross_encoder=NoReranker(),
)


@asynccontextmanager
async def lifespan(_app):
    await graphiti.build_indices_and_constraints()
    yield


app = FastAPI(lifespan=lifespan)


class Node(BaseModel):
    id: str
    type: str
    name: str
    text: str
    attributes: dict = {}


class Link(BaseModel):
    source: str
    target: str
    type: str
    fact: str
    attributes: dict = {}


class Write(BaseModel):
    group: str
    nodes: list[Node] = []
    links: list[Link] = []


@app.post("/write")
async def write(body: Write):
    now = datetime.now(timezone.utc)
    nodes = [EntityNode(uuid=node_uuid(body.group, n.id), name=n.name, group_id=body.group, labels=[n.type],
                        summary=n.text, attributes={**n.attributes, "ob_id": n.id}) for n in body.nodes]
    edges = [EntityEdge(uuid=node_uuid(body.group, f"{link.source} {link.type} {link.target}"),
                        source_node_uuid=node_uuid(body.group, link.source),
                        target_node_uuid=node_uuid(body.group, link.target), name=link.type, fact=link.fact,
                        group_id=body.group, created_at=now, valid_at=now, attributes=link.attributes)
             for link in body.links]
    # One batch of embeddings and one transaction for the whole write.
    await create_entity_node_embeddings(graphiti.embedder, nodes)
    await create_entity_edge_embeddings(graphiti.embedder, edges)
    await add_nodes_and_edges_bulk(graphiti.driver, [], [], nodes, edges, graphiti.embedder)
    return {"nodes": len(body.nodes), "links": len(body.links)}


class Search(BaseModel):
    group: str
    query: str
    types: list[str] = []
    limit: int = 20


@app.post("/search")
async def search(body: Search):
    nodes_config = NODE_HYBRID_SEARCH_RRF.model_copy(update={"limit": body.limit})
    edges_config = EDGE_HYBRID_SEARCH_RRF.model_copy(update={"limit": body.limit})
    found = SearchFilters(node_labels=body.types or None)
    nodes = await graphiti.search_(body.query, config=nodes_config, group_ids=[body.group], search_filter=found)
    facts = await graphiti.search_(body.query, config=edges_config, group_ids=[body.group])
    return {
        "nodes": [n.uuid for n in nodes.nodes],
        "facts": [{"source": e.source_node_uuid, "target": e.target_node_uuid, "fact": e.fact} for e in facts.edges],
    }


@app.get("/healthz")
async def healthz():
    await graphiti.driver.execute_query("RETURN 1")
    return {"ok": True}
