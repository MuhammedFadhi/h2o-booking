-- One concurrent poster. Variables: doc_key (posting_key of the document), go (start time, so all workers fire together).
-- Runs as inventory_owner, the only role allowed to call the engine.
\set ON_ERROR_STOP 0
SELECT pg_sleep(greatest(0, extract(epoch FROM (:'go'::timestamptz - clock_timestamp()))));
SET ROLE inventory_owner;
SELECT 'WORKER_RESULT|' || :'doc_key' || '|replayed=' || (r ->> 'replayed') || '|entries=' || (r ->> 'entries')
FROM (SELECT inventory.post_document(
        d.id, '00000000-0000-0000-0000-00000000c003'::uuid, inventory.today(),
        (SELECT jsonb_agg(jsonb_build_object('line_id', l.id, 'item_id', l.item_id, 'warehouse_id', d.from_warehouse_id, 'bucket', 'available',
                                             'transfer_id', NULL, 'serial_id', NULL, 'qty', -l.qty_requested, 'reverses_id', NULL))
           FROM inventory.document_line l WHERE l.document_id = d.id)) AS r
        FROM inventory.document d WHERE d.posting_key = :'doc_key') x;
