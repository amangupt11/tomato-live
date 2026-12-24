-- 004_batching.sql : remember when an offer batches a second order onto a rider's existing trip
ALTER TABLE offers ADD COLUMN batched_with uuid[];
