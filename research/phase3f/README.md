# Phase 3F 盤前研究預先計算
純 Python 3.11+。只讀 V2 輸出。程式不連線、不部署、不處理持股，輸出留在私人工作區。上游須以 TWSE 公告檢查臨時休市。內建日曆取自 0139f4d，限 2026–2027。
每次在空目錄放入 precompute.py 及同批 manifest.json、summary.json、TWSE-compact.json。以下例子以收盤日及次交易日為參數。

1. python precompute.py query 2026-12-14 產生唯讀 D1 SQL。僅取已通過研究條件者最近 26 交易日，將查詢結果 bars3f 欄的 JSON 陣列原樣存為 bars.json。SQL 為空則略過。
2. python precompute.py night 2026-12-14 產生 research_2026-12-14.json。READY 表示研究計算通過，R1_ONLY 表示缺少可靠 W30。不允許覆寫。程式不接受部分母體替代。雜湊用於一致性檢查，並非簽章。08:30 另由排程整合市況、法人及經確認持股。
3. 盤前 08:50 後獨立下載三檔至 fresh/，記錄本次實際開始取數的台北時間。python precompute.py verify 2026-12-14 2026-12-15 2026-12-15T08:50:05+08:00 。時間只是範例。驗證通過僅允許研究比對，正式決策仍須完成市場與個股複驗。異常停用快取，禁止事後補造交易。
4. 測試使用私人回歸資料夾，包含上述三檔、bars.csv（日期、代號、收高低量參考價）和已核實的 study.csv（代號、名稱、型態等，依 W30 排序，R1 位於第八欄）。python test_precompute.py 資料夾 2026-12-14 2026-12-15 。測試僅用記憶體 SQLite，時鐘為模擬值。
