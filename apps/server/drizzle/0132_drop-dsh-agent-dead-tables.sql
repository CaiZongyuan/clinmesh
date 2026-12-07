-- Retire unused legacy DSH agent proposal tables introduced in 0043_dsh-agent-integration.sql.
-- Drop in reverse foreign-key dependency order.
DROP TABLE agent_review_decision;
DROP TABLE agent_proposal;
DROP TABLE agent_tool_call;
DROP TABLE agent_page_context;
