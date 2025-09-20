import { MDocument } from "@mastra/rag";

export type RagSetupOptions = {
	connectionString: string;
	schemaName?: string;
	pool?: {
		max?: number;
		idleTimeoutMillis?: number;
		connectionTimeoutMillis?: number;
	};
};

export async function buildRagAndSearch(query: string, options: RagSetupOptions) {
    const document: MDocument = MDocument.fromText("Hello, world!");
    const chunks = await document.chunk({ strategy: "recursive", size: 512, overlap: 50 });

    // Send chunks to backend for embedding + upsert
    await fetch("/rag/upsert", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ texts: chunks.map((c) => c.text) }),
    });

    // Query backend for semantic search
    const res = await fetch("/rag/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, k: 3 }),
    });
    const data = await res.json();
    return data.results;
}