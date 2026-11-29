# Bench comparison

- **Before:** 2026-11-16T21-10-04 — main@01bb588d063d (clean), 5 reps, seed "setu-bench-v1"
- **After:** 2026-11-16T23-03-08 — main@01bb588d063d + uncommitted (client/src/auth/authService.js, client/src/lib/device.js, client/src/sync/syncEngine.js, server/routes/sync.js, server/sync/pullRules.js, server/test/pullRules.test.js; diff sha256 9ab30c2a7e178d8d2547a3da392af6fc0bbd8408c66088f936963107fde502e0), 5 reps, seed "setu-bench-v1"

Medians from each run's summary.csv. Change = (after − before) ÷ before. Timings are localhost wall-clock and vary run to run; bytes, requests and rows are what a design change moves.

## E1

| condition | metric | unit | before (median) | after (median) | change |
| --- | --- | --- | --- | --- | --- |
| N=100 | pusher_sync_time | ms | 211 | 639 | +203.4% |
| N=100 | push_phase_time | ms | 200 | 617 | +208.0% |
| N=100 | push_phase_requests | count | 2 | 2 | 0.0% |
| N=100 | push_phase_bytes_up | bytes | 37,052 | 37,052 | 0.0% |
| N=100 | push_phase_bytes_down | bytes | 19,766 | 19,766 | 0.0% |
| N=100 | pusher_whole_sync_requests | count | 5 | 5 | 0.0% |
| N=100 | pusher_whole_sync_bytes | bytes | 60,362 | 60,408 | +0.1% |
| N=100 | pusher_echo_rows | count | 0 | 0 | 0% |
| N=100 | pusher_echo_bytes | bytes | 2,008 | 2,054 | +2.3% |
| N=100 | puller_sync_time | ms | 10.89 | 61.45 | +464.1% |
| N=100 | puller_requests | count | 3 | 3 | 0.0% |
| N=100 | puller_bytes_up | bytes | 1,194 | 1,240 | +3.9% |
| N=100 | puller_bytes_down | bytes | 66,511 | 66,511 | 0.0% |
| N=100 | puller_bytes_gzip_bodies_modeled | bytes | 8,767 | 8,830 | +0.7% |
| N=100 | mean_payload | bytes | 174 | 174 | 0.0% |
| N=100 | push_phase_modeled_2g | s | 10.49 | 10.49 | 0.0% |
| N=100 | push_phase_modeled_3g | s | 1.74 | 1.74 | 0.0% |
| N=100 | puller_modeled_2g | s | 12.93 | 12.94 | +0.1% |
| N=100 | puller_modeled_3g | s | 2.25 | 2.26 | +0.0% |
| N=1000 | pusher_sync_time | ms | 2,483 | 5,198 | +109.4% |
| N=1000 | push_phase_time | ms | 2,433 | 5,142 | +111.3% |
| N=1000 | push_phase_requests | count | 20 | 20 | 0.0% |
| N=1000 | push_phase_bytes_up | bytes | 369,938 | 369,938 | 0.0% |
| N=1000 | push_phase_bytes_down | bytes | 197,660 | 197,660 | 0.0% |
| N=1000 | pusher_whole_sync_requests | count | 28 | 23 | -17.9% |
| N=1000 | pusher_whole_sync_bytes | bytes | 951,209 | 571,188 | -40.0% |
| N=1000 | pusher_echo_rows | count | 585 | 0 | -100.0% |
| N=1000 | pusher_echo_bytes | bytes | 382,868 | 2,054 | -99.5% |
| N=1000 | puller_sync_time | ms | 63.16 | 93.3 | +47.7% |
| N=1000 | puller_requests | count | 12 | 12 | 0.0% |
| N=1000 | puller_bytes_up | bytes | 5,838 | 6,298 | +7.9% |
| N=1000 | puller_bytes_down | bytes | 649,435 | 649,435 | 0.0% |
| N=1000 | puller_bytes_gzip_bodies_modeled | bytes | 69,358 | 70,037 | +1.0% |
| N=1000 | mean_payload | bytes | 173 | 173 | 0.0% |
| N=1000 | push_phase_modeled_2g | s | 105 | 105 | 0.0% |
| N=1000 | push_phase_modeled_3g | s | 17.35 | 17.35 | 0.0% |
| N=1000 | puller_modeled_2g | s | 113 | 113 | +0.1% |
| N=1000 | puller_modeled_3g | s | 16.71 | 16.71 | +0.1% |
| N=5000 | pusher_sync_time | ms | 24,861 | 24,424 | -1.8% |
| N=5000 | push_phase_time | ms | 23,826 | 23,873 | +0.2% |
| N=5000 | push_phase_requests | count | 100 | 100 | 0.0% |
| N=5000 | push_phase_bytes_up | bytes | 1,848,701 | 1,848,701 | 0.0% |
| N=5000 | push_phase_bytes_down | bytes | 988,300 | 988,300 | 0.0% |
| N=5000 | pusher_whole_sync_requests | count | 150 | 103 | -31.3% |
| N=5000 | pusher_whole_sync_bytes | bytes | 5,965,101 | 2,840,591 | -52.4% |
| N=5000 | pusher_echo_rows | count | 4,790 | 0 | -100.0% |
| N=5000 | pusher_echo_bytes | bytes | 3,126,820 | 2,054 | -99.9% |
| N=5000 | puller_sync_time | ms | 413 | 736 | +78.3% |
| N=5000 | puller_requests | count | 52 | 52 | 0.0% |
| N=5000 | puller_bytes_up | bytes | 26,478 | 28,778 | +8.7% |
| N=5000 | puller_bytes_down | bytes | 3,239,478 | 3,239,478 | 0.0% |
| N=5000 | puller_bytes_gzip_bodies_modeled | bytes | 338,056 | 340,148 | +0.6% |
| N=5000 | mean_payload | bytes | 173 | 173 | 0.0% |
| N=5000 | push_phase_modeled_2g | s | 524 | 524 | 0.0% |
| N=5000 | push_phase_modeled_3g | s | 86.74 | 86.74 | 0.0% |
| N=5000 | puller_modeled_2g | s | 559 | 559 | +0.1% |
| N=5000 | puller_modeled_3g | s | 80.92 | 80.97 | +0.1% |
| N=10000 | pusher_sync_time | ms | 42,534 | 41,827 | -1.7% |
| N=10000 | push_phase_time | ms | 38,872 | 39,973 | +2.8% |
| N=10000 | push_phase_requests | count | 200 | 200 | 0.0% |
| N=10000 | push_phase_bytes_up | bytes | 3,693,350 | 3,693,350 | 0.0% |
| N=10000 | push_phase_bytes_down | bytes | 1,976,600 | 1,976,600 | 0.0% |
| N=10000 | pusher_whole_sync_requests | count | 300 | 203 | -32.3% |
| N=10000 | pusher_whole_sync_bytes | bytes | 12,015,780 | 5,673,540 | -52.8% |
| N=10000 | pusher_echo_rows | count | 9,714 | 0 | -100.0% |
| N=10000 | pusher_echo_bytes | bytes | 6,343,020 | 2,054 | -100.0% |
| N=10000 | puller_sync_time | ms | 1,518 | 4,164 | +174.3% |
| N=10000 | puller_requests | count | 102 | 102 | 0.0% |
| N=10000 | puller_bytes_up | bytes | 52,278 | 56,878 | +8.8% |
| N=10000 | puller_bytes_down | bytes | 6,473,227 | 6,473,227 | 0.0% |
| N=10000 | puller_bytes_gzip_bodies_modeled | bytes | 671,165 | 676,231 | +0.8% |
| N=10000 | mean_payload | bytes | 172 | 172 | 0.0% |
| N=10000 | push_phase_modeled_2g | s | 1,047 | 1,047 | 0.0% |
| N=10000 | push_phase_modeled_3g | s | 173 | 173 | 0.0% |
| N=10000 | puller_modeled_2g | s | 1,115 | 1,116 | +0.1% |
| N=10000 | puller_modeled_3g | s | 161 | 161 | +0.1% |

## E2

| condition | metric | unit | before (median) | after (median) | change |
| --- | --- | --- | --- | --- | --- |
| N=100,k=0% | changed_records | count | 0 | 0 | 0% |
| N=100,k=0% | delta_sync_bytes | bytes | 3,718 | 3,764 | +1.2% |
| N=100,k=0% | delta_sync_requests | count | 3 | 3 | 0.0% |
| N=100,k=0% | delta_sync_time | ms | 7.68 | 20.17 | +162.6% |
| N=100,k=0% | full_redownload_bytes | bytes | 67,705 | 67,751 | +0.1% |
| N=100,k=0% | full_redownload_requests | count | 3 | 3 | 0.0% |
| N=100,k=0% | full_redownload_time | ms | 8.89 | 22.27 | +150.6% |
| N=100,k=0% | bytes_reduction_vs_full | percent | 94.51 | 94.44 | -0.1% |
| N=100,k=0% | download_bytes_reduction_vs_full | percent | 96.47 | 96.47 | 0.0% |
| N=100,k=0% | delta_modeled_2g | s | 2.69 | 2.7 | +0.3% |
| N=100,k=0% | full_modeled_2g | s | 12.93 | 12.94 | +0.1% |
| N=100,k=0% | delta_modeled_3g | s | 0.97 | 0.98 | +0.1% |
| N=100,k=0% | full_modeled_3g | s | 2.25 | 2.26 | +0.0% |
| N=100,k=1% | changed_records | count | 1 | 1 | 0.0% |
| N=100,k=1% | delta_sync_bytes | bytes | 4,318 | 4,364 | +1.1% |
| N=100,k=1% | delta_sync_requests | count | 3 | 3 | 0.0% |
| N=100,k=1% | delta_sync_time | ms | 10.66 | 27.89 | +161.6% |
| N=100,k=1% | full_redownload_bytes | bytes | 67,642 | 67,688 | +0.1% |
| N=100,k=1% | full_redownload_requests | count | 3 | 3 | 0.0% |
| N=100,k=1% | full_redownload_time | ms | 9.17 | 41.44 | +352.0% |
| N=100,k=1% | bytes_reduction_vs_full | percent | 93.61 | 93.55 | -0.1% |
| N=100,k=1% | download_bytes_reduction_vs_full | percent | 95.56 | 95.56 | 0.0% |
| N=100,k=1% | delta_modeled_2g | s | 2.79 | 2.8 | +0.3% |
| N=100,k=1% | full_modeled_2g | s | 12.92 | 12.93 | +0.1% |
| N=100,k=1% | delta_modeled_3g | s | 0.99 | 0.99 | +0.1% |
| N=100,k=1% | full_modeled_3g | s | 2.25 | 2.25 | +0.0% |
| N=100,k=5% | changed_records | count | 5 | 5 | 0.0% |
| N=100,k=5% | delta_sync_bytes | bytes | 6,883 | 6,929 | +0.7% |
| N=100,k=5% | delta_sync_requests | count | 3 | 3 | 0.0% |
| N=100,k=5% | delta_sync_time | ms | 11.36 | 43.95 | +287.0% |
| N=100,k=5% | full_redownload_bytes | bytes | 67,556 | 67,602 | +0.1% |
| N=100,k=5% | full_redownload_requests | count | 3 | 3 | 0.0% |
| N=100,k=5% | full_redownload_time | ms | 11.78 | 21.3 | +80.8% |
| N=100,k=5% | bytes_reduction_vs_full | percent | 89.85 | 89.79 | -0.1% |
| N=100,k=5% | download_bytes_reduction_vs_full | percent | 91.72 | 91.72 | 0.0% |
| N=100,k=5% | delta_modeled_2g | s | 3.2 | 3.21 | +0.2% |
| N=100,k=5% | full_modeled_2g | s | 12.91 | 12.92 | +0.1% |
| N=100,k=5% | delta_modeled_3g | s | 1.04 | 1.04 | +0.1% |
| N=100,k=5% | full_modeled_3g | s | 2.25 | 2.25 | +0.0% |
| N=100,k=10% | changed_records | count | 10 | 10 | 0.0% |
| N=100,k=10% | delta_sync_bytes | bytes | 10,057 | 10,103 | +0.5% |
| N=100,k=10% | delta_sync_requests | count | 3 | 3 | 0.0% |
| N=100,k=10% | delta_sync_time | ms | 7.5 | 18.69 | +149.4% |
| N=100,k=10% | full_redownload_bytes | bytes | 67,644 | 67,690 | +0.1% |
| N=100,k=10% | full_redownload_requests | count | 3 | 3 | 0.0% |
| N=100,k=10% | full_redownload_time | ms | 10.64 | 45.44 | +327.1% |
| N=100,k=10% | bytes_reduction_vs_full | percent | 85.08 | 85.03 | -0.1% |
| N=100,k=10% | download_bytes_reduction_vs_full | percent | 86.88 | 86.88 | 0.0% |
| N=100,k=10% | delta_modeled_2g | s | 3.71 | 3.72 | +0.2% |
| N=100,k=10% | full_modeled_2g | s | 12.92 | 12.93 | +0.1% |
| N=100,k=10% | delta_modeled_3g | s | 1.1 | 1.1 | +0.1% |
| N=100,k=10% | full_modeled_3g | s | 2.25 | 2.25 | +0.0% |
| N=1000,k=0% | changed_records | count | 0 | 0 | 0% |
| N=1000,k=0% | delta_sync_bytes | bytes | 3,718 | 3,764 | +1.2% |
| N=1000,k=0% | delta_sync_requests | count | 3 | 3 | 0.0% |
| N=1000,k=0% | delta_sync_time | ms | 12.78 | 16.97 | +32.8% |
| N=1000,k=0% | full_redownload_bytes | bytes | 655,273 | 655,733 | +0.1% |
| N=1000,k=0% | full_redownload_requests | count | 12 | 12 | 0.0% |
| N=1000,k=0% | full_redownload_time | ms | 56.17 | 175 | +212.1% |
| N=1000,k=0% | bytes_reduction_vs_full | percent | 99.43 | 99.43 | -0.0% |
| N=1000,k=0% | download_bytes_reduction_vs_full | percent | 99.64 | 99.64 | 0.0% |
| N=1000,k=0% | delta_modeled_2g | s | 2.69 | 2.7 | +0.3% |
| N=1000,k=0% | full_modeled_2g | s | 113 | 113 | +0.1% |
| N=1000,k=0% | delta_modeled_3g | s | 0.97 | 0.98 | +0.1% |
| N=1000,k=0% | full_modeled_3g | s | 16.71 | 16.71 | +0.1% |
| N=1000,k=1% | changed_records | count | 10 | 10 | 0.0% |
| N=1000,k=1% | delta_sync_bytes | bytes | 10,190 | 10,236 | +0.5% |
| N=1000,k=1% | delta_sync_requests | count | 3 | 3 | 0.0% |
| N=1000,k=1% | delta_sync_time | ms | 9.59 | 31.8 | +231.8% |
| N=1000,k=1% | full_redownload_bytes | bytes | 655,157 | 655,617 | +0.1% |
| N=1000,k=1% | full_redownload_requests | count | 12 | 12 | 0.0% |
| N=1000,k=1% | full_redownload_time | ms | 50.7 | 112 | +120.1% |
| N=1000,k=1% | bytes_reduction_vs_full | percent | 98.45 | 98.44 | -0.0% |
| N=1000,k=1% | download_bytes_reduction_vs_full | percent | 98.64 | 98.64 | 0.0% |
| N=1000,k=1% | delta_modeled_2g | s | 3.73 | 3.74 | +0.2% |
| N=1000,k=1% | full_modeled_2g | s | 113 | 113 | +0.1% |
| N=1000,k=1% | delta_modeled_3g | s | 1.1 | 1.1 | +0.1% |
| N=1000,k=1% | full_modeled_3g | s | 16.7 | 16.71 | +0.1% |
| N=1000,k=5% | changed_records | count | 50 | 50 | 0.0% |
| N=1000,k=5% | delta_sync_bytes | bytes | 35,657 | 35,703 | +0.1% |
| N=1000,k=5% | delta_sync_requests | count | 3 | 3 | 0.0% |
| N=1000,k=5% | delta_sync_time | ms | 9.54 | 41.08 | +330.7% |
| N=1000,k=5% | full_redownload_bytes | bytes | 654,979 | 655,439 | +0.1% |
| N=1000,k=5% | full_redownload_requests | count | 12 | 12 | 0.0% |
| N=1000,k=5% | full_redownload_time | ms | 43.2 | 102 | +135.2% |
| N=1000,k=5% | bytes_reduction_vs_full | percent | 94.56 | 94.55 | -0.0% |
| N=1000,k=5% | download_bytes_reduction_vs_full | percent | 94.72 | 94.72 | 0.0% |
| N=1000,k=5% | delta_modeled_2g | s | 7.81 | 7.81 | +0.1% |
| N=1000,k=5% | full_modeled_2g | s | 113 | 113 | +0.1% |
| N=1000,k=5% | delta_modeled_3g | s | 1.61 | 1.61 | +0.1% |
| N=1000,k=5% | full_modeled_3g | s | 16.7 | 16.71 | +0.1% |
| N=1000,k=10% | changed_records | count | 100 | 100 | 0.0% |
| N=1000,k=10% | delta_sync_bytes | bytes | 67,930 | 67,976 | +0.1% |
| N=1000,k=10% | delta_sync_requests | count | 3 | 3 | 0.0% |
| N=1000,k=10% | delta_sync_time | ms | 10.12 | 20.31 | +100.8% |
| N=1000,k=10% | full_redownload_bytes | bytes | 654,984 | 655,444 | +0.1% |
| N=1000,k=10% | full_redownload_requests | count | 12 | 12 | 0.0% |
| N=1000,k=10% | full_redownload_time | ms | 48.71 | 113 | +132.1% |
| N=1000,k=10% | bytes_reduction_vs_full | percent | 89.63 | 89.63 | +0.0% |
| N=1000,k=10% | download_bytes_reduction_vs_full | percent | 89.74 | 89.74 | 0.0% |
| N=1000,k=10% | delta_modeled_2g | s | 12.97 | 12.98 | +0.1% |
| N=1000,k=10% | full_modeled_2g | s | 113 | 113 | +0.1% |
| N=1000,k=10% | delta_modeled_3g | s | 2.26 | 2.26 | +0.0% |
| N=1000,k=10% | full_modeled_3g | s | 16.7 | 16.71 | +0.1% |
| N=5000,k=0% | changed_records | count | 0 | 0 | 0% |
| N=5000,k=0% | delta_sync_bytes | bytes | 3,718 | 3,764 | +1.2% |
| N=5000,k=0% | delta_sync_requests | count | 3 | 3 | 0.0% |
| N=5000,k=0% | delta_sync_time | ms | 15.32 | 39.73 | +159.3% |
| N=5000,k=0% | full_redownload_bytes | bytes | 3,265,956 | 3,268,256 | +0.1% |
| N=5000,k=0% | full_redownload_requests | count | 52 | 52 | 0.0% |
| N=5000,k=0% | full_redownload_time | ms | 449 | 598 | +33.2% |
| N=5000,k=0% | bytes_reduction_vs_full | percent | 99.89 | 99.88 | -0.0% |
| N=5000,k=0% | download_bytes_reduction_vs_full | percent | 99.93 | 99.93 | 0.0% |
| N=5000,k=0% | delta_modeled_2g | s | 2.69 | 2.7 | +0.3% |
| N=5000,k=0% | full_modeled_2g | s | 559 | 559 | +0.1% |
| N=5000,k=0% | delta_modeled_3g | s | 0.97 | 0.98 | +0.1% |
| N=5000,k=0% | full_modeled_3g | s | 80.92 | 80.97 | +0.1% |
| N=5000,k=1% | changed_records | count | 50 | 50 | 0.0% |
| N=5000,k=1% | delta_sync_bytes | bytes | 35,768 | 35,814 | +0.1% |
| N=5000,k=1% | delta_sync_requests | count | 3 | 3 | 0.0% |
| N=5000,k=1% | delta_sync_time | ms | 15.13 | 41.8 | +176.2% |
| N=5000,k=1% | full_redownload_bytes | bytes | 3,265,813 | 3,268,113 | +0.1% |
| N=5000,k=1% | full_redownload_requests | count | 52 | 52 | 0.0% |
| N=5000,k=1% | full_redownload_time | ms | 409 | 756 | +85.1% |
| N=5000,k=1% | bytes_reduction_vs_full | percent | 98.9 | 98.9 | -0.0% |
| N=5000,k=1% | download_bytes_reduction_vs_full | percent | 98.94 | 98.94 | 0.0% |
| N=5000,k=1% | delta_modeled_2g | s | 7.82 | 7.83 | +0.1% |
| N=5000,k=1% | full_modeled_2g | s | 559 | 559 | +0.1% |
| N=5000,k=1% | delta_modeled_3g | s | 1.62 | 1.62 | +0.1% |
| N=5000,k=1% | full_modeled_3g | s | 80.92 | 80.96 | +0.1% |
| N=5000,k=5% | changed_records | count | 250 | 250 | 0.0% |
| N=5000,k=5% | delta_sync_bytes | bytes | 166,437 | 166,575 | +0.1% |
| N=5000,k=5% | delta_sync_requests | count | 5 | 5 | 0.0% |
| N=5000,k=5% | delta_sync_time | ms | 33.15 | 84.78 | +155.8% |
| N=5000,k=5% | full_redownload_bytes | bytes | 3,265,794 | 3,268,094 | +0.1% |
| N=5000,k=5% | full_redownload_requests | count | 52 | 52 | 0.0% |
| N=5000,k=5% | full_redownload_time | ms | 411 | 618 | +50.5% |
| N=5000,k=5% | bytes_reduction_vs_full | percent | 94.9 | 94.9 | -0.0% |
| N=5000,k=5% | download_bytes_reduction_vs_full | percent | 94.94 | 94.94 | 0.0% |
| N=5000,k=5% | delta_modeled_2g | s | 30.13 | 30.15 | +0.1% |
| N=5000,k=5% | full_modeled_2g | s | 559 | 559 | +0.1% |
| N=5000,k=5% | delta_modeled_3g | s | 4.83 | 4.83 | +0.1% |
| N=5000,k=5% | full_modeled_3g | s | 80.92 | 80.96 | +0.1% |
| N=5000,k=10% | changed_records | count | 500 | 500 | 0.0% |
| N=5000,k=10% | delta_sync_bytes | bytes | 329,485 | 329,715 | +0.1% |
| N=5000,k=10% | delta_sync_requests | count | 7 | 7 | 0.0% |
| N=5000,k=10% | delta_sync_time | ms | 53.82 | 58.95 | +9.5% |
| N=5000,k=10% | full_redownload_bytes | bytes | 3,266,102 | 3,268,402 | +0.1% |
| N=5000,k=10% | full_redownload_requests | count | 52 | 52 | 0.0% |
| N=5000,k=10% | full_redownload_time | ms | 397 | 517 | +30.2% |
| N=5000,k=10% | bytes_reduction_vs_full | percent | 89.91 | 89.91 | +0.0% |
| N=5000,k=10% | download_bytes_reduction_vs_full | percent | 89.94 | 89.94 | 0.0% |
| N=5000,k=10% | delta_modeled_2g | s | 57.62 | 57.65 | +0.1% |
| N=5000,k=10% | full_modeled_2g | s | 559 | 559 | +0.1% |
| N=5000,k=10% | delta_modeled_3g | s | 8.69 | 8.69 | +0.1% |
| N=5000,k=10% | full_modeled_3g | s | 80.92 | 80.97 | +0.1% |
| N=10000,k=0% | changed_records | count | 0 | 0 | 0% |
| N=10000,k=0% | delta_sync_bytes | bytes | 3,718 | 3,764 | +1.2% |
| N=10000,k=0% | delta_sync_requests | count | 3 | 3 | 0.0% |
| N=10000,k=0% | delta_sync_time | ms | 17.63 | 19.49 | +10.6% |
| N=10000,k=0% | full_redownload_bytes | bytes | 6,525,505 | 6,530,105 | +0.1% |
| N=10000,k=0% | full_redownload_requests | count | 102 | 102 | 0.0% |
| N=10000,k=0% | full_redownload_time | ms | 1,476 | 4,208 | +185.1% |
| N=10000,k=0% | bytes_reduction_vs_full | percent | 99.94 | 99.94 | -0.0% |
| N=10000,k=0% | download_bytes_reduction_vs_full | percent | 99.96 | 99.96 | 0.0% |
| N=10000,k=0% | delta_modeled_2g | s | 2.69 | 2.7 | +0.3% |
| N=10000,k=0% | full_modeled_2g | s | 1,115 | 1,116 | +0.1% |
| N=10000,k=0% | delta_modeled_3g | s | 0.97 | 0.98 | +0.1% |
| N=10000,k=0% | full_modeled_3g | s | 161 | 161 | +0.1% |
| N=10000,k=1% | changed_records | count | 100 | 100 | 0.0% |
| N=10000,k=1% | delta_sync_bytes | bytes | 67,668 | 67,714 | +0.1% |
| N=10000,k=1% | delta_sync_requests | count | 3 | 3 | 0.0% |
| N=10000,k=1% | delta_sync_time | ms | 22.9 | 24.44 | +6.8% |
| N=10000,k=1% | full_redownload_bytes | bytes | 6,525,989 | 6,530,589 | +0.1% |
| N=10000,k=1% | full_redownload_requests | count | 102 | 102 | 0.0% |
| N=10000,k=1% | full_redownload_time | ms | 3,848 | 3,011 | -21.8% |
| N=10000,k=1% | bytes_reduction_vs_full | percent | 98.96 | 98.96 | +0.0% |
| N=10000,k=1% | download_bytes_reduction_vs_full | percent | 98.98 | 98.98 | 0.0% |
| N=10000,k=1% | delta_modeled_2g | s | 12.93 | 12.93 | +0.1% |
| N=10000,k=1% | full_modeled_2g | s | 1,116 | 1,116 | +0.1% |
| N=10000,k=1% | delta_modeled_3g | s | 2.25 | 2.25 | +0.0% |
| N=10000,k=1% | full_modeled_3g | s | 161 | 161 | +0.1% |
| N=10000,k=5% | changed_records | count | 500 | 500 | 0.0% |
| N=10000,k=5% | delta_sync_bytes | bytes | 329,446 | 329,676 | +0.1% |
| N=10000,k=5% | delta_sync_requests | count | 7 | 7 | 0.0% |
| N=10000,k=5% | delta_sync_time | ms | 50.86 | 56.03 | +10.2% |
| N=10000,k=5% | full_redownload_bytes | bytes | 6,526,667 | 6,531,267 | +0.1% |
| N=10000,k=5% | full_redownload_requests | count | 102 | 102 | 0.0% |
| N=10000,k=5% | full_redownload_time | ms | 7,526 | 7,902 | +5.0% |
| N=10000,k=5% | bytes_reduction_vs_full | percent | 94.95 | 94.95 | +0.0% |
| N=10000,k=5% | download_bytes_reduction_vs_full | percent | 94.97 | 94.97 | 0.0% |
| N=10000,k=5% | delta_modeled_2g | s | 57.61 | 57.65 | +0.1% |
| N=10000,k=5% | full_modeled_2g | s | 1,116 | 1,116 | +0.1% |
| N=10000,k=5% | delta_modeled_3g | s | 8.69 | 8.69 | +0.1% |
| N=10000,k=5% | full_modeled_3g | s | 161 | 161 | +0.1% |
| N=10000,k=10% | changed_records | count | 1,000 | 1,000 | 0.0% |
| N=10000,k=10% | delta_sync_bytes | bytes | 657,650 | 658,110 | +0.1% |
| N=10000,k=10% | delta_sync_requests | count | 12 | 12 | 0.0% |
| N=10000,k=10% | delta_sync_time | ms | 97.06 | 118 | +21.4% |
| N=10000,k=10% | full_redownload_bytes | bytes | 6,527,501 | 6,532,101 | +0.1% |
| N=10000,k=10% | full_redownload_requests | count | 102 | 102 | 0.0% |
| N=10000,k=10% | full_redownload_time | ms | 8,939 | 6,835 | -23.5% |
| N=10000,k=10% | bytes_reduction_vs_full | percent | 89.92 | 89.92 | +0.0% |
| N=10000,k=10% | download_bytes_reduction_vs_full | percent | 89.95 | 89.95 | 0.0% |
| N=10000,k=10% | delta_modeled_2g | s | 114 | 114 | +0.1% |
| N=10000,k=10% | full_modeled_2g | s | 1,116 | 1,117 | +0.1% |
| N=10000,k=10% | delta_modeled_3g | s | 16.75 | 16.76 | +0.1% |
| N=10000,k=10% | full_modeled_3g | s | 161 | 161 | +0.1% |

## E3

| condition | metric | unit | before (median) | after (median) | change |
| --- | --- | --- | --- | --- | --- |
| D=2,serialized | pushes | count | 745 | 746 | +0.1% |
| D=2,serialized | conflicts_detected | count | 73 | 76 | +4.1% |
| D=2,serialized | conflicts_expected_oracle | count | 73 | 76 | +4.1% |
| D=2,serialized | oracle_mismatches | count | 0 | 0 | 0% |
| D=2,serialized | lost_updates | count | 0 | 0 | 0% |
| D=2,serialized | version_regressions | count | 0 | 0 | 0% |
| D=2,serialized | duplicate_deliveries | count | 0 | 0 | 0% |
| D=2,serialized | final_state_mismatches | count | 0 | 0 | 0% |
| D=2,serialized | max_concurrent_syncs | count | 1 | 1 | 0.0% |
| D=2,serialized | edits_while_own_sync_in_flight | count | 0 | 0 | 0% |
| D=2,concurrent | pushes | count | 751 | 751 | 0.0% |
| D=2,concurrent | conflicts_detected | count | 74 | 78 | +5.4% |
| D=2,concurrent | conflicts_expected_oracle | count | 74 | 78 | +5.4% |
| D=2,concurrent | oracle_mismatches | count | 0 | 0 | 0% |
| D=2,concurrent | lost_updates | count | 0 | 0 | 0% |
| D=2,concurrent | version_regressions | count | 0 | 0 | 0% |
| D=2,concurrent | duplicate_deliveries | count | 0 | 0 | 0% |
| D=2,concurrent | final_state_mismatches | count | 0 | 0 | 0% |
| D=2,concurrent | max_concurrent_syncs | count | 2 | 2 | 0.0% |
| D=2,concurrent | edits_while_own_sync_in_flight | count | 16 | 17 | +6.3% |
| D=5,serialized | pushes | count | 752 | 751 | -0.1% |
| D=5,serialized | conflicts_detected | count | 224 | 218 | -2.7% |
| D=5,serialized | conflicts_expected_oracle | count | 224 | 218 | -2.7% |
| D=5,serialized | oracle_mismatches | count | 0 | 0 | 0% |
| D=5,serialized | lost_updates | count | 0 | 0 | 0% |
| D=5,serialized | version_regressions | count | 0 | 0 | 0% |
| D=5,serialized | duplicate_deliveries | count | 0 | 0 | 0% |
| D=5,serialized | final_state_mismatches | count | 0 | 0 | 0% |
| D=5,serialized | max_concurrent_syncs | count | 1 | 1 | 0.0% |
| D=5,serialized | edits_while_own_sync_in_flight | count | 0 | 0 | 0% |
| D=5,concurrent | pushes | count | 739 | 742 | +0.4% |
| D=5,concurrent | conflicts_detected | count | 221 | 218 | -1.4% |
| D=5,concurrent | conflicts_expected_oracle | count | 221 | 218 | -1.4% |
| D=5,concurrent | oracle_mismatches | count | 0 | 0 | 0% |
| D=5,concurrent | lost_updates | count | 0 | 0 | 0% |
| D=5,concurrent | version_regressions | count | 0 | 0 | 0% |
| D=5,concurrent | duplicate_deliveries | count | 0 | 0 | 0% |
| D=5,concurrent | final_state_mismatches | count | 0 | 0 | 0% |
| D=5,concurrent | max_concurrent_syncs | count | 5 | 5 | 0.0% |
| D=5,concurrent | edits_while_own_sync_in_flight | count | 7 | 7 | 0.0% |
| D=10,serialized | pushes | count | 753 | 757 | +0.5% |
| D=10,serialized | conflicts_detected | count | 301 | 306 | +1.7% |
| D=10,serialized | conflicts_expected_oracle | count | 301 | 306 | +1.7% |
| D=10,serialized | oracle_mismatches | count | 0 | 0 | 0% |
| D=10,serialized | lost_updates | count | 0 | 0 | 0% |
| D=10,serialized | version_regressions | count | 0 | 0 | 0% |
| D=10,serialized | duplicate_deliveries | count | 0 | 0 | 0% |
| D=10,serialized | final_state_mismatches | count | 0 | 0 | 0% |
| D=10,serialized | max_concurrent_syncs | count | 1 | 1 | 0.0% |
| D=10,serialized | edits_while_own_sync_in_flight | count | 0 | 0 | 0% |
| D=10,concurrent | pushes | count | 736 | 739 | +0.4% |
| D=10,concurrent | conflicts_detected | count | 303 | 305 | +0.7% |
| D=10,concurrent | conflicts_expected_oracle | count | 303 | 305 | +0.7% |
| D=10,concurrent | oracle_mismatches | count | 0 | 0 | 0% |
| D=10,concurrent | lost_updates | count | 0 | 0 | 0% |
| D=10,concurrent | version_regressions | count | 0 | 0 | 0% |
| D=10,concurrent | duplicate_deliveries | count | 0 | 0 | 0% |
| D=10,concurrent | final_state_mismatches | count | 0 | 0 | 0% |
| D=10,concurrent | max_concurrent_syncs | count | 6 | 7 | +16.7% |
| D=10,concurrent | edits_while_own_sync_in_flight | count | 2 | 3 | +50.0% |

## E4

| condition | metric | unit | before (median) | after (median) | change |
| --- | --- | --- | --- | --- | --- |
| offset=−24 h | records_on_server | count | 500 | 500 | 0.0% |
| offset=−24 h | setu_missed | count | 0 | 0 | 0% |
| offset=−24 h | naive_missed | count | 0 | 0 | 0% |
| offset=−24 h | setu_rows_delivered | count | 544 | 543 | -0.2% |
| offset=−24 h | naive_rows_delivered | count | 5,888 | 5,548 | -5.8% |
| offset=−24 h | setu_redundant_rows | count | 0 | 0 | 0% |
| offset=−24 h | naive_redundant_rows | count | 5,345 | 5,008 | -6.3% |
| offset=−24 h | setu_bytes_down | bytes | 429,862 | 431,763 | +0.4% |
| offset=−24 h | naive_bytes_down | bytes | 3,895,326 | 3,673,701 | -5.7% |
| offset=−24 h | setu_syncs | count | 35 | 35 | 0.0% |
| offset=−24 h | naive_syncs | count | 34 | 33 | -2.9% |
| offset=−10 min | records_on_server | count | 500 | 500 | 0.0% |
| offset=−10 min | setu_missed | count | 0 | 0 | 0% |
| offset=−10 min | naive_missed | count | 0 | 0 | 0% |
| offset=−10 min | setu_rows_delivered | count | 548 | 548 | 0.0% |
| offset=−10 min | naive_rows_delivered | count | 5,414 | 6,271 | +15.8% |
| offset=−10 min | setu_redundant_rows | count | 0 | 0 | 0% |
| offset=−10 min | naive_redundant_rows | count | 4,866 | 5,712 | +17.4% |
| offset=−10 min | setu_bytes_down | bytes | 430,333 | 431,450 | +0.3% |
| offset=−10 min | naive_bytes_down | bytes | 3,568,586 | 4,127,403 | +15.7% |
| offset=−10 min | setu_syncs | count | 33 | 35 | +6.1% |
| offset=−10 min | naive_syncs | count | 31 | 36 | +16.1% |
| offset=0 | records_on_server | count | 500 | 500 | 0.0% |
| offset=0 | setu_missed | count | 0 | 0 | 0% |
| offset=0 | naive_missed | count | 0 | 0 | 0% |
| offset=0 | setu_rows_delivered | count | 545 | 552 | +1.3% |
| offset=0 | naive_rows_delivered | count | 558 | 590 | +5.7% |
| offset=0 | setu_redundant_rows | count | 0 | 0 | 0% |
| offset=0 | naive_redundant_rows | count | 16 | 34 | +112.5% |
| offset=0 | setu_bytes_down | bytes | 424,866 | 447,001 | +5.2% |
| offset=0 | naive_bytes_down | bytes | 438,280 | 477,803 | +9.0% |
| offset=0 | setu_syncs | count | 33 | 40 | +21.2% |
| offset=0 | naive_syncs | count | 34 | 44 | +29.4% |
| offset=+10 min | records_on_server | count | 500 | 500 | 0.0% |
| offset=+10 min | setu_missed | count | 0 | 0 | 0% |
| offset=+10 min | naive_missed | count | 500 | 500 | 0.0% |
| offset=+10 min | setu_rows_delivered | count | 538 | 550 | +2.2% |
| offset=+10 min | naive_rows_delivered | count | 0 | 0 | 0% |
| offset=+10 min | setu_redundant_rows | count | 0 | 0 | 0% |
| offset=+10 min | naive_redundant_rows | count | 0 | 0 | 0% |
| offset=+10 min | setu_bytes_down | bytes | 422,828 | 457,475 | +8.2% |
| offset=+10 min | naive_bytes_down | bytes | 77,550 | 108,100 | +39.4% |
| offset=+10 min | setu_syncs | count | 34 | 44 | +29.4% |
| offset=+10 min | naive_syncs | count | 33 | 46 | +39.4% |
| offset=+24 h | records_on_server | count | 500 | 500 | 0.0% |
| offset=+24 h | setu_missed | count | 0 | 0 | 0% |
| offset=+24 h | naive_missed | count | 500 | 500 | 0.0% |
| offset=+24 h | setu_rows_delivered | count | 543 | 548 | +0.9% |
| offset=+24 h | naive_rows_delivered | count | 0 | 0 | 0% |
| offset=+24 h | setu_redundant_rows | count | 0 | 0 | 0% |
| offset=+24 h | naive_redundant_rows | count | 0 | 0 | 0% |
| offset=+24 h | setu_bytes_down | bytes | 430,598 | 450,384 | +4.6% |
| offset=+24 h | naive_bytes_down | bytes | 79,900 | 98,700 | +23.5% |
| offset=+24 h | setu_syncs | count | 35 | 42 | +20.0% |
| offset=+24 h | naive_syncs | count | 34 | 42 | +23.5% |

## E5

| condition | metric | unit | before (median) | after (median) | change |
| --- | --- | --- | --- | --- | --- |
| M=25,setu,page=7 | pages | count | 4 | 4 | 0.0% |
| M=25,setu,page=7 | rows_delivered | count | 25 | 25 | 0.0% |
| M=25,setu,page=7 | duplicates | count | 0 | 0 | 0% |
| M=25,setu,page=7 | missed | count | 0 | 0 | 0% |
| M=25,setu,page=100 | pages | count | 1 | 1 | 0.0% |
| M=25,setu,page=100 | rows_delivered | count | 25 | 25 | 0.0% |
| M=25,setu,page=100 | duplicates | count | 0 | 0 | 0% |
| M=25,setu,page=100 | missed | count | 0 | 0 | 0% |
| M=25,setu,page=500 | pages | count | 1 | 1 | 0.0% |
| M=25,setu,page=500 | rows_delivered | count | 25 | 25 | 0.0% |
| M=25,setu,page=500 | duplicates | count | 0 | 0 | 0% |
| M=25,setu,page=500 | missed | count | 0 | 0 | 0% |
| M=25,naive,page=100 | pages | count | 1 | 1 | 0.0% |
| M=25,naive,page=100 | rows_delivered | count | 25 | 25 | 0.0% |
| M=25,naive,page=100 | duplicates | count | 0 | 0 | 0% |
| M=25,naive,page=100 | missed | count | 0 | 0 | 0% |
| M=250,setu,page=7 | pages | count | 36 | 36 | 0.0% |
| M=250,setu,page=7 | rows_delivered | count | 250 | 250 | 0.0% |
| M=250,setu,page=7 | duplicates | count | 0 | 0 | 0% |
| M=250,setu,page=7 | missed | count | 0 | 0 | 0% |
| M=250,setu,page=100 | pages | count | 3 | 3 | 0.0% |
| M=250,setu,page=100 | rows_delivered | count | 250 | 250 | 0.0% |
| M=250,setu,page=100 | duplicates | count | 0 | 0 | 0% |
| M=250,setu,page=100 | missed | count | 0 | 0 | 0% |
| M=250,setu,page=500 | pages | count | 1 | 1 | 0.0% |
| M=250,setu,page=500 | rows_delivered | count | 250 | 250 | 0.0% |
| M=250,setu,page=500 | duplicates | count | 0 | 0 | 0% |
| M=250,setu,page=500 | missed | count | 0 | 0 | 0% |
| M=250,naive,page=100 | pages | count | 2 | 2 | 0.0% |
| M=250,naive,page=100 | rows_delivered | count | 100 | 100 | 0.0% |
| M=250,naive,page=100 | duplicates | count | 0 | 0 | 0% |
| M=250,naive,page=100 | missed | count | 150 | 150 | 0.0% |
| M=2500,setu,page=7 | pages | count | 358 | 358 | 0.0% |
| M=2500,setu,page=7 | rows_delivered | count | 2,500 | 2,500 | 0.0% |
| M=2500,setu,page=7 | duplicates | count | 0 | 0 | 0% |
| M=2500,setu,page=7 | missed | count | 0 | 0 | 0% |
| M=2500,setu,page=100 | pages | count | 25 | 25 | 0.0% |
| M=2500,setu,page=100 | rows_delivered | count | 2,500 | 2,500 | 0.0% |
| M=2500,setu,page=100 | duplicates | count | 0 | 0 | 0% |
| M=2500,setu,page=100 | missed | count | 0 | 0 | 0% |
| M=2500,setu,page=500 | pages | count | 5 | 5 | 0.0% |
| M=2500,setu,page=500 | rows_delivered | count | 2,500 | 2,500 | 0.0% |
| M=2500,setu,page=500 | duplicates | count | 0 | 0 | 0% |
| M=2500,setu,page=500 | missed | count | 0 | 0 | 0% |
| M=2500,naive,page=100 | pages | count | 2 | 2 | 0.0% |
| M=2500,naive,page=100 | rows_delivered | count | 100 | 100 | 0.0% |
| M=2500,naive,page=100 | duplicates | count | 0 | 0 | 0% |
| M=2500,naive,page=100 | missed | count | 2,400 | 2,400 | 0.0% |

## E6

| condition | metric | unit | before (median) | after (median) | change |
| --- | --- | --- | --- | --- | --- |
| k=1,kept_server | push_to_filed | ms | 9.71 | 9.37 | -3.5% |
| k=1,kept_server | push_to_visible_in_queue | ms | 15.13 | 13.73 | -9.2% |
| k=1,kept_server | resolve_all | ms | 11.44 | 10.69 | -6.6% |
| k=1,kept_server | resolve_to_converged | ms | 1,121 | 1,125 | +0.4% |
| k=1,kept_server | convergence_syncs | count | 10 | 10 | 0.0% |
| k=1,kept_server | convergence_bytes | bytes | 40,934 | 40,794 | -0.3% |
| k=1,kept_client | push_to_filed | ms | 9.49 | 25.4 | +167.6% |
| k=1,kept_client | push_to_visible_in_queue | ms | 14.69 | 36.73 | +150.1% |
| k=1,kept_client | resolve_all | ms | 13.55 | 29.13 | +114.9% |
| k=1,kept_client | resolve_to_converged | ms | 1,116 | 1,244 | +11.5% |
| k=1,kept_client | convergence_syncs | count | 10 | 10 | 0.0% |
| k=1,kept_client | convergence_bytes | bytes | 41,608 | 42,068 | +1.1% |
| k=1,merged | push_to_filed | ms | 9.45 | 24.87 | +163.0% |
| k=1,merged | push_to_visible_in_queue | ms | 13.94 | 36.23 | +159.8% |
| k=1,merged | resolve_all | ms | 11.83 | 32.3 | +173.0% |
| k=1,merged | resolve_to_converged | ms | 1,130 | 1,197 | +6.0% |
| k=1,merged | convergence_syncs | count | 10 | 10 | 0.0% |
| k=1,merged | convergence_bytes | bytes | 41,414 | 41,874 | +1.1% |
| k=50,kept_server | push_to_filed | ms | 263 | 400 | +51.7% |
| k=50,kept_server | push_to_visible_in_queue | ms | 270 | 411 | +52.1% |
| k=50,kept_server | resolve_all | ms | 458 | 647 | +41.3% |
| k=50,kept_server | resolve_to_converged | ms | 1,121 | 1,212 | +8.1% |
| k=50,kept_server | convergence_syncs | count | 10 | 10 | 0.0% |
| k=50,kept_server | convergence_bytes | bytes | 227,730 | 196,261 | -13.8% |
| k=50,kept_client | push_to_filed | ms | 236 | 291 | +23.3% |
| k=50,kept_client | push_to_visible_in_queue | ms | 246 | 313 | +26.8% |
| k=50,kept_client | resolve_all | ms | 465 | 566 | +21.8% |
| k=50,kept_client | resolve_to_converged | ms | 1,124 | 1,111 | -1.2% |
| k=50,kept_client | convergence_syncs | count | 10 | 10 | 0.0% |
| k=50,kept_client | convergence_bytes | bytes | 252,636 | 253,096 | +0.2% |
| k=50,merged | push_to_filed | ms | 244 | 480 | +97.2% |
| k=50,merged | push_to_visible_in_queue | ms | 256 | 508 | +98.7% |
| k=50,merged | resolve_all | ms | 474 | 1,099 | +132.1% |
| k=50,merged | resolve_to_converged | ms | 1,123 | 1,253 | +11.6% |
| k=50,merged | convergence_syncs | count | 10 | 10 | 0.0% |
| k=50,merged | convergence_bytes | bytes | 251,976 | 252,452 | +0.2% |

## E7

| condition | metric | unit | before (median) | after (median) | change |
| --- | --- | --- | --- | --- | --- |
| production build | precache_files | count | 9 | 9 | 0.0% |
| production build | precache_raw | bytes | 445,134 | 445,201 | +0.0% |
| production build | precache_gzip_modeled | bytes | 145,760 | 145,792 | +0.0% |
| production build | sw_and_runtime_raw | bytes | 16,968 | 16,968 | 0.0% |
| production build | sw_and_runtime_gzip_modeled | bytes | 6,248 | 6,248 | 0.0% |
| production build | build_time | ms | 4,235 | 6,768 | +59.8% |
