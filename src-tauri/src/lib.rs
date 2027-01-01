// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/
mod idcard;
mod printer;
mod queue_print;

pub mod auth;
pub mod attachment;
pub mod camera;
pub mod camera_stream;
pub mod cards;
pub mod codes;
pub mod dashboard;
pub mod db;
pub mod devices;
pub mod disbursement;
pub mod fund_accounts;
pub mod party_banks;
pub mod domain;
pub mod ime;
pub mod ledger;
pub mod masters;
pub mod order_import;
pub mod order_delete;
pub mod orders;
pub mod outbound;
pub mod onvif;
pub mod payments;
pub mod prefs;
pub mod processing;
pub mod qc;
pub mod reports;
pub mod rbac;
pub mod scale;
pub mod search;
pub mod serial;
pub mod payment_methods;
pub mod settlements;
pub mod stock;
pub mod stock_count;
pub mod stock_loss;
pub mod stock_transfer;
pub mod system;
pub mod station_sync;
pub mod titlebar;
pub mod fees;
pub mod window;

use tauri::Manager;

#[tauri::command]
fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

/// 启动顺序：注册插件 → 打开站点库并补齐迁移（03 §6）→ 托管连接 → 注册命令。
/// 迁移失败**不进入事件循环**：宁可启动失败并留下 `startup_error.log`，
/// 也不能让磅房拿着一个结构对不上的库收粮。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 摄像头免授权（不弹"允许使用摄像头"）走 WebView2 的浏览器参数。这行**不能**改回
    // `tauri.conf.json` 里主窗口的 `additionalBrowserArgs`：那个字段按窗口配，而 JS 侧
    // （`src/lib/display-window.ts`）新建的对外大屏窗带不上同一份参数，于是两个 WebView2
    // 拿着不同的环境参数去共用同一个用户数据目录——第二扇窗的 webview 永远起不来，
    // 现象就是按 F2 只闪出一个空框、前端对它的所有调用一律报
    // `failed to receive message from webview`。环境变量由 WebView2 加载器追加进本进程
    // 每个环境的参数里，所有窗口拿到的参数因此始终一致。
    std::env::set_var(
        "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
        // 四条都是原先写在主窗口 `additionalBrowserArgs` 里的，一条不能丢
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --use-fake-ui-for-media-stream",
    );
    // 调试构建（tauri dev）放行连错锁定：反复试错不该把账号锁死没法自测，
    // 顺带能把此前已锁的账号直接登进去。release 装机仍按 02 §11 锁定；
    // 单元测试不跑这条启动路径，锁定契约照常由 tests/auth_contract.rs 守着。
    #[cfg(debug_assertions)]
    auth::set_lockout_disabled(true);

    let app_builder = tauri::Builder::default()
        // 进程单实例：一台磅房机同时只许跑一份程序。地磅的 COM 口、身份证阅读器、UVC 摄像头
        // 都是独占的，站点库也不该被两个进程各写各的——所以第二次启动（双击桌面图标、开机自启
        // 撞上已经开着的实例）不再起一份，而是把已经开着的那扇主窗口叫到前台。
        // 三条接线口径都是硬的，别动：
        //  1. **必须排在所有插件最前面**。插件的 setup 在 `Builder::build()` 里同步跑，而 config
        //     里的窗口和下面这个 `.setup()`（开库、跑迁移、起托盘）要等到事件循环 Ready 才跑，
        //     于是第二个进程在碰到数据库之前就被 `std::process::exit(0)` 带走——既不会闪一扇空窗，
        //     也不会拿着库锁跟第一个进程抢。
        //  2. 唤回主窗口走 [`window::show_main`]，与托盘左键同一条路（解最小化 → 显示 → 抢焦点）。
        //     这条回调就发生在主线程收 WM_COPYDATA 的时候，只做三下窗口调用，不能在这里等库、等硬件。
        //     选了"关闭时藏进托盘"的人根本看不见窗口，双击图标 == 从托盘把它叫回来，正是这一下。
        //  3. 恢复向导末尾的 `system::app_restart` 不会被自己挡住：插件挂在 `RunEvent::Exit` 上
        //     释放互斥体，而 tauri 的 restart 是在这批 Exit 事件跑完之后才 spawn 新进程。
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            window::show_main(app);
        }))
        .plugin(tauri_plugin_opener::init())
        // 只用到"选一个已存在的文件"这一个能力：备份页导入外部副本的原生文件选择框
        .plugin(tauri_plugin_dialog::init());

    // 更新检查（「关于 → 检查更新」）：前端 @tauri-apps/plugin-updater 拉取清单、
    // 本插件做 minisign 验签与静默安装。更新源与公钥在 tauri.conf.json 的
    // plugins.updater（首位是 Gitee 发行版里的 latest.json，安装包从发行版附件下载；
    // raw 清单与 GitHub 依次兜底）；签名私钥只存在于 GitHub Secrets，本地构建不受影响。
    //
    // 商店版（`--features store-build`）这一行整体不存在：Microsoft Store 要求应用
    // 更新走商店通道，指向 GitHub Releases 的装内更新必须拔掉。唯一开关就是这一个
    // cfg——前端不许自己猜通道，只问 `system::app_update_channel`（见 Cargo.toml）。
    #[cfg(not(feature = "store-build"))]
    let app_builder = app_builder.plugin(tauri_plugin_updater::Builder::new().build());

    let app = app_builder
        .setup(|app| {
            let dir = app
                .path()
                .app_data_dir()
                .map_err(|e| -> Box<dyn std::error::Error> { Box::new(e) })?;
            match db::open_and_migrate(&dir, env!("CARGO_PKG_VERSION")) {
                Ok((database, report)) => {
                    if !report.applied.is_empty() {
                        eprintln!(
                            "[banghe] 数据库结构 {} → {}，已执行 {:?}",
                            report.from_version, report.to_version, report.applied
                        );
                    }
                    if let Some(path) = &report.backup_path {
                        // 覆盖安装后的首次启动往往没有任何待跑脚本（结构没变），
                        // 上面那条迁移日志不会响——快照必须单独留一行，现场翻
                        // startup 输出时能确认"这次安装确实拍了退路"。
                        eprintln!("[banghe] 升级快照已生成：{}", path.display());
                    }
                    if !report.healed.is_empty() {
                        // 只在「脚本内容一字未改、老库记的是换行归一之前的字节哈希」时发生，
                        // 补记一次即永久收敛。留日志是为了现场排查时看得出来。
                        eprintln!("[banghe] 迁移校验和按换行归一补记：{:?}", report.healed);
                    }
                    app.manage(database);
                    app.manage(auth::AuthState::default());
                    // 地磅读线程的归宿：start/stop/status 三个命令共用这一个通道句柄
                    app.manage(scale::ScaleHub::default());
                    // 实时画面的归宿：一台机**一条** RTSP 会话（引用计数订户共用），
                    // start/stop/status 三个命令与两个推帧事件都挂在这一个句柄上。
                    app.manage(camera_stream::CameraStreamHub::default());
                    // 自动备份线程必须在上面几个 manage 之后起：它第一轮就要取 `Db` 与
                    // 备份目录，早一步只会拿到"数据库尚未就绪"然后整天空转。
                    system::spawn_auto_backup(app.handle().clone());
                    // 托盘：主窗口可以被设成"关闭时藏进去"，所以图标必须在进事件循环之前
                    // 就在。建不出来不拦启动——`window::close_behavior` 会因此回落到退出。
                    if let Err(e) = window::setup_tray(app.handle()) {
                        eprintln!("[banghe] {e}；本次运行的「隐藏到托盘」不可用，关闭窗口一律退出");
                    }
                    // 开机直接聚焦进主窗口的场合不会有 Focused 事件（窗口本来就是焦点），
                    // 那正是"第一枪扫不出来"的那一台机——起动态同一个窗口切一次英文输入法态。
                    if let Some(main) = app.get_webview_window(window::MAIN_LABEL) {
                        ime::force_alphanumeric(&main);
                    }
                    Ok(())
                }
                Err(e) => {
                    // 磅房机没有控制台：先把可读提示落盘，再中止启动
                    db::migrate::write_startup_error(&dir, &e);
                    Err(Box::new(e) as Box<dyn std::error::Error>)
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            greet,
            printer::printer_list,
            printer::printer_list_queues,
            printer::printer_status,
            printer::printer_self_test,
            printer::print_weigh_ticket,
            printer::print_receipt,
            queue_print::print_receipt_queue,
            camera::camera_list_local,
            camera::camera_detect,
            camera::camera_detect_auto,
            onvif::camera_detect_onvif,
            onvif::camera_onvif_discover,
            camera_stream::camera_stream_start,
            camera_stream::camera_stream_stop,
            camera_stream::camera_stream_status,
            onvif::camera_ptz_probe,
            onvif::camera_ptz_move,
            onvif::camera_ptz_stop,
            auth::auth_login,
            auth::auth_first_run_state,
            auth::auth_first_run_setup,
            auth::auth_session,
            auth::auth_touch,
            auth::auth_lock,
            auth::auth_unlock,
            auth::auth_logout,
            auth::auth_change_password,
            auth::auth_reset_password,
            auth::auth_bootstrap_password,
            auth::auth_verify_supervisor,
            masters::master_station,
            masters::master_varieties,
            masters::master_warehouses,
            masters::master_slots,
            masters::master_prices,
            masters::master_staff,
            masters::master_save_variety,
            masters::master_delete_variety,
            masters::master_save_warehouse,
            masters::master_save_slot,
            masters::master_delete_warehouse,
            masters::master_delete_slot,
            masters::master_save_price,
            masters::master_save_staff,
            masters::master_settings,
            masters::master_save_setting,
            masters::master_quick_options,
            masters::master_save_quick_option,
            masters::master_delete_quick_option,
            masters::master_variety_grades,
            masters::master_variety_grades_all,
            masters::master_save_variety_grade,
            masters::master_delete_variety_grade,
            masters::master_variety_categories,
            masters::master_save_variety_category,
            masters::master_delete_variety_category,
            masters::master_bag_types,
            masters::master_save_bag_type,
            masters::master_delete_bag_type,
            masters::master_banks,
            masters::master_save_bank,
            masters::master_delete_bank,
            masters::master_custom_fields,
            masters::master_custom_field_entities,
            masters::master_save_custom_field,
            masters::master_delete_custom_field,
            masters::master_custom_field_value_rows,
            rbac::rbac_matrix_get,
            rbac::rbac_matrix_set,
            dashboard::dashboard_data,
            orders::party_list,
            orders::party_get,
            orders::party_save,
            orders::party_delete,
            orders::party_verify_set,
            orders::party_phone_set,
            orders::party_photo_set,
            orders::party_photo,
            orders::party_id_card,
            orders::order_get,
            orders::order_open,
            orders::order_list,
            orders::order_create,
            order_import::order_import_preview,
            order_import::order_import_excel,
            order_import::order_import_template_save,
            order_delete::order_delete,
            orders::order_capture,
            orders::capture_photo,
            orders::qc_save,
            orders::qc_list,
            orders::order_settle,
            orders::order_set_grade,
            orders::order_set_variety,
            orders::order_set_party,
            orders::order_set_price,
            orders::order_update,
            orders::print_log_add,
            orders::order_void,
            orders::settlement_of_order,
            orders::order_assign_destination,
            cards::card_pool_list,
            cards::card_pool_register,
            cards::card_pool_retire,
            cards::card_pool_restore,
            cards::card_pool_delete,
            cards::card_issue,
            cards::card_locate,
            cards::card_release,
            reports::report_daily,
            reports::settlement_list,
            ledger::report_ledger,
            ledger::report_quality,
            ledger::report_parties,
            ledger::report_staff,
            settlements::settlement_get,
            settlements::settlement_pending,
            settlements::settlement_credits,
            settlements::payment_add_targeted,
            settlements::settlement_assign_agency,
            settlements::payment_batch_add,
            settlements::org_payment_add,
            payment_methods::payment_method_list,
            payment_methods::payment_method_save,
            payment_methods::payment_method_set_active,
            payment_methods::payment_method_delete,
            party_banks::party_bank_list,
            party_banks::party_bank_add,
            party_banks::party_bank_disable,
            fund_accounts::fund_account_list,
            fund_accounts::fund_account_save,
            fund_accounts::fund_account_set_active,
            fund_accounts::fund_account_set_default,
            fund_accounts::fund_account_delete,
            fund_accounts::fund_account_reveal,
            outbound::outbound_list,
            outbound::outbound_get,
            outbound::outbound_save,
            outbound::outbound_complete,
            outbound::outbound_void,
            outbound::outbound_reverse,
            outbound::outbound_delete,
            outbound::outbound_capture,
            stock::stock_balance,
            stock::stock_movements,
            stock::stock_snapshot,
            stock_transfer::stock_transfer_create,
            stock_transfer::stock_transfer_list,
            stock_transfer::stock_transfer_detail,
            stock_transfer::stock_transfer_reverse,
            stock_count::stock_count_create,
            stock_count::stock_count_list,
            stock_count::stock_count_detail,
            stock_count::stock_count_reverse,
            stock_loss::stock_loss_create,
            stock_loss::stock_loss_list,
            stock_loss::stock_loss_detail,
            stock_loss::stock_loss_reverse,
            processing::processing_list,
            processing::processing_detail,
            processing::processing_save,
            processing::processing_confirm,
            processing::processing_void,
            processing::processing_reverse,
            idcard::idcard_status,
            idcard::idcard_read,
            idcard::ic_read,
            system::audit_list,
            system::backup_status,
            system::backup_run,
            system::backup_verify,
            system::backup_reveal,
            system::backup_import,
            system::export_write,
            system::export_open,
        system::station_export_json,
        system::station_import_json,
        system::station_import_file,
            system::db_health,
            system::restore_preflight,
            system::restore_apply,
            system::app_restart,
            system::app_exit,
            system::app_update_channel,
            prefs::prefs_read,
            prefs::prefs_write,
            titlebar::titlebar_set_dark,
            qc::qc_get,
            qc::qc_queue_list,
            devices::device_list,
            devices::device_test,
            devices::device_enabled,
            devices::device_mock,
            devices::scale_select,
            devices::device_config_update,
            devices::device_probe_report,
            devices::device_create,
            devices::device_update,
            devices::device_delete,
            payments::payment_list,
            payments::payment_method_dist,
            disbursement::disbursement_org_list,
            disbursement::disbursement_org_get,
            disbursement::disbursement_org_regions,
            disbursement::disbursement_org_options,
            disbursement::disbursement_org_contracts,
            disbursement::disbursement_org_pending,
            disbursement::disbursement_org_batches,
            disbursement::disbursement_breakdown,
            disbursement::party_contract_list,
            disbursement::party_effective_contract,
            disbursement::contract_reconcile_pending,
            disbursement::contract_review_unbacked,
            disbursement::disbursement_org_enable,
            disbursement::disbursement_org_update,
            disbursement::disbursement_org_status,
            disbursement::contract_save,
            disbursement::contract_terminate,
            disbursement::contract_reconcile_confirm,
            disbursement::settlement_designate,
            search::search_global,
            fees::fee_item_list,
            fees::fee_item_save,
            fees::fee_provider_list,
            fees::fee_provider_save,
            fees::fee_rate_list,
            fees::fee_rate_save,
            fees::fee_doc_get,
            fees::fee_assign,
            fees::fee_preview,
            fees::fee_record_list,
            fees::fee_provider_summary,
            fees::fee_pay_preview,
            fees::fee_pay,
            fees::fee_payment_list,
            fees::fee_payment_get,
            fees::fee_payment_revoke,
            scale::scale_start,
            scale::scale_stop,
            scale::scale_status,
            serial::serial_list
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| match event {
        // 主窗口的 ✕ 先拦下来，由 `window` 模块按偏好决定是退出还是藏进托盘
        // （外接展示窗不拦，关它就是关它）。
        tauri::RunEvent::WindowEvent { label, event, .. } => {
            // 输入法只在这个窗口拿到焦点时切英文态（扫码枪是键盘设备，中文输入法会吞它的
            // 按键，见 `ime` 模块头）。只翻"中文/英文"这一个开关，不换输入法、不解绑。
            if matches!(event, tauri::WindowEvent::Focused(true)) {
                if let Some(w) = app_handle.get_webview_window(&label) {
                    ime::force_alphanumeric(&w);
                }
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if label == window::MAIN_LABEL {
                    api.prevent_close();
                    window::on_main_close_requested(app_handle.clone());
                }
            }
        }
        // §7 WAL 收尾：退出时收敛 -wal 文件并更新统计，防止它无限增长
        tauri::RunEvent::Exit => {
            // 画面线程先收：它们各握着一条 RTSP 会话，退出前 TEARDOWN 得发得出去，
            // 否则摄像机侧要等满会话超时才肯放掉这条连接。
            if let Some(hub) = app_handle.try_state::<camera_stream::CameraStreamHub>() {
                hub.shutdown();
            }
            // 串口先还回去：读线程不退，进程就带着开着的 COM 口消失，
            // 下次接上仪表可能直接报"端口被占用"。
            if let Some(hub) = app_handle.try_state::<scale::ScaleHub>() {
                hub.shutdown();
            }
            if let Some(database) = app_handle.try_state::<db::Db>() {
                database.checkpoint_wal();
            }
        }
        _ => {}
    });
}
