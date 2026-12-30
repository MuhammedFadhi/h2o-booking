-- One concurrent caller of the public API path (inventory.api_*), as the superuser of the test cluster (= Supabase "postgres").
-- Variables: op (dispatch | receive | post), doc_id, rkey (receipt key, receive only), tag (run suffix), go (common start time).
\set ON_ERROR_STOP 0
SELECT pg_sleep(greatest(0, extract(epoch FROM (:'go'::timestamptz - clock_timestamp()))));
SELECT :'op' = 'dispatch' AS is_dispatch, :'op' = 'receive' AS is_receive, :'op' = 'post' AS is_post \gset

\if :is_dispatch
SELECT 'WORKER2|dispatch|replayed=' || (r ->> 'replayed')
  FROM (SELECT inventory.api_transfer_dispatch('00000000-0000-0000-0000-00000000c010'::uuid, 'conc-m1@test.local', :'doc_id'::uuid,
          (SELECT jsonb_build_object('lines', coalesce(jsonb_agg(jsonb_build_object('line_id', l.id, 'serials', jsonb_build_array('CS1-' || :'tag', 'CS2-' || :'tag'))) FILTER (WHERE i.sku = 'CONC-4-' || :'tag'), '[]'::jsonb))
             FROM inventory.document_line l JOIN inventory.item i ON i.id = l.item_id WHERE l.document_id = :'doc_id'::uuid)) AS r) x;
\endif
\if :is_receive
SELECT 'WORKER2|receive|replayed=' || (r ->> 'replayed')
  FROM (SELECT inventory.api_transfer_receive('00000000-0000-0000-0000-00000000c011'::uuid, 'conc-m2@test.local', :'doc_id'::uuid, :'rkey', '{}'::jsonb) AS r) x;
\endif
\if :is_post
SELECT 'WORKER2|post|replayed=' || (r ->> 'replayed')
  FROM (SELECT inventory.api_doc_post('00000000-0000-0000-0000-00000000c010'::uuid, 'conc-m1@test.local', :'doc_id'::uuid, NULL) AS r) x;
\endif
