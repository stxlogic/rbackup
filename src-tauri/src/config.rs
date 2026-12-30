//! Versioned desktop configuration. Keep the scheduler's single-target profile intact.
use crate::{
    password_file,
    restic::Maintenance,
    scheduler::{self, Profile, Schedule},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    path::{Path, PathBuf},
};

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Profiles {
    version: u32,
    profiles: Vec<BackupProfile>,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Repositories {
    version: u32,
    repositories: Vec<Repository>,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BackupProfile {
    id: String,
    name: String,
    repository_ids: [String; 1],
    source_files: Vec<String>,
    exclude_files: Vec<String>,
    tags: Vec<String>,
    schedule: Schedule,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Repository {
    id: String,
    name: String,
    location: String,
    password_file: String,
    managed_password: bool,
    no_password: bool,
    read_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    maintenance: Option<Maintenance>,
}

#[derive(Clone, Deserialize, Serialize)]
struct Catalog {
    profiles: Profiles,
    repositories: Repositories,
}

fn lines(s: &str) -> Vec<String> {
    if s.is_empty() {
        Vec::new()
    } else {
        s.split('\n').map(String::from).collect()
    }
}

impl Profile {
    fn only_name_changed(&self, next: &Self) -> bool {
        let mut renamed = self.clone();
        renamed.name.clone_from(&next.name);
        renamed == *next
    }
}

impl Catalog {
    fn parse(
        profiles: serde_json::Value,
        repositories: serde_json::Value,
        home: &Path,
    ) -> Result<Self, String> {
        let catalog = Self {
            profiles: serde_json::from_value(profiles).map_err(|_| "Invalid profiles.json")?,
            repositories: serde_json::from_value(repositories)
                .map_err(|_| "Invalid repositories.json")?,
        };
        catalog.validate(home)?;
        Ok(catalog)
    }

    fn validate(&self, home: &Path) -> Result<(), String> {
        if self.profiles.version != 1 || self.repositories.version != 1 {
            return Err("Unsupported configuration version.".into());
        }
        let mut available = HashSet::new();
        for r in &self.repositories.repositories {
            scheduler::validate_id(&r.id)?;
            if !available.insert(&r.id) {
                return Err("Duplicate repository ID.".into());
            }
            if (r.no_password && !r.password_file.is_empty())
                || (r.managed_password
                    && !password_file::is_managed_path(home, Path::new(&r.password_file)))
            {
                return Err("Invalid repository credential settings.".into());
            }
            if let Some(m) = &r.maintenance
                && [m.keep_last, m.keep_daily, m.keep_weekly, m.keep_monthly]
                    .iter()
                    .any(|&n| n > 10000)
            {
                return Err("Invalid retention count.".into());
            }
        }
        let mut ids = HashSet::new();
        for p in &self.profiles.profiles {
            scheduler::validate_id(&p.id)?;
            if !ids.insert(&p.id) || !available.remove(&p.repository_ids[0]) {
                return Err("Duplicate profile or invalid repository assignment.".into());
            }
            scheduler::schedule_days(&p.schedule)?;
            if p.schedule.weekdays.iter().any(|d| *d > 6) {
                return Err("Invalid weekday.".into());
            }
            for list in [&p.source_files, &p.exclude_files, &p.tags] {
                if list.iter().any(|s| s.contains(['\r', '\n']))
                    || (list.len() == 1 && list[0].is_empty())
                {
                    return Err("Invalid multiline profile entry.".into());
                }
            }
        }
        if !available.is_empty() {
            return Err("Unassigned repository.".into());
        }
        Ok(())
    }

    fn join(&self) -> Vec<Profile> {
        self.profiles
            .profiles
            .iter()
            .map(|p| {
                let r = self
                    .repositories
                    .repositories
                    .iter()
                    .find(|r| r.id == p.repository_ids[0])
                    .expect("validated assignment");
                Profile {
                    id: p.id.clone(),
                    name: p.name.clone(),
                    repository: r.location.clone(),
                    sources: p.source_files.join("\n"),
                    excludes: p.exclude_files.join("\n"),
                    tags: p.tags.join("\n"),
                    password_file: r.password_file.clone(),
                    managed_password: r.managed_password,
                    no_password: r.no_password,
                    read_only: r.read_only,
                    maintenance: r.maintenance.clone(),
                }
            })
            .collect()
    }

    fn update(&mut self, profiles: &[Profile]) -> Result<(), String> {
        for item in profiles {
            let p = self
                .profiles
                .profiles
                .iter_mut()
                .find(|p| p.id == item.id)
                .ok_or("Unknown profile.")?;
            let r = self
                .repositories
                .repositories
                .iter_mut()
                .find(|r| r.id == p.repository_ids[0])
                .ok_or("Unknown repository.")?;
            if r.name == p.name {
                r.name.clone_from(&item.name);
            }
            p.name.clone_from(&item.name);
            p.source_files = lines(&item.sources);
            p.exclude_files = lines(&item.excludes);
            p.tags = lines(&item.tags);
            r.location.clone_from(&item.repository);
            r.password_file.clone_from(&item.password_file);
            r.no_password = item.no_password;
            r.managed_password = item.managed_password;
            r.read_only = item.read_only;
            r.maintenance.clone_from(&item.maintenance);
        }
        Ok(())
    }
}

pub(crate) fn directory(dev: bool) -> Result<PathBuf, String> {
    let root = dirs::config_dir().ok_or("Cannot locate configuration directory.")?;
    Ok(root.join(if dev { "rbackup-dev" } else { "rbackup" }))
}

type Settings = BTreeMap<String, String>;

struct Store {
    dir: PathBuf,
    state: PathBuf,
    home: PathBuf,
}

impl Catalog {
    fn revision(&self) -> Result<String, String> {
        Ok(format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(self).map_err(|e| e.to_string())?)
        ))
    }

    fn reconcile(&mut self, rows: &[Profile]) -> Result<(), String> {
        let mut keep = HashSet::new();
        for row in rows {
            scheduler::validate_id(&row.id)?;
            if !keep.insert(&row.id) {
                return Err("Duplicate profile ID.".into());
            }
            if !self.profiles.profiles.iter().any(|p| p.id == row.id) {
                let id = uuid::Uuid::new_v4().to_string();
                self.repositories.repositories.push(Repository {
                    id: id.clone(),
                    name: row.name.clone(),
                    location: String::new(),
                    password_file: String::new(),
                    managed_password: false,
                    no_password: false,
                    read_only: false,
                    maintenance: None,
                });
                self.profiles.profiles.push(BackupProfile {
                    id: row.id.clone(),
                    name: row.name.clone(),
                    repository_ids: [id],
                    source_files: vec![],
                    exclude_files: vec![],
                    tags: vec![],
                    schedule: scheduler::installed_schedule(&row.id)?.unwrap_or_default(),
                });
            }
        }
        self.profiles.profiles.retain(|p| keep.contains(&p.id));
        self.repositories.repositories.retain(|r| {
            self.profiles
                .profiles
                .iter()
                .any(|p| p.repository_ids[0] == r.id)
        });
        self.update(rows)
    }
}

fn read<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Option<T>, String> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|_| format!("Invalid JSON in {}.", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Cannot read {}: {e}", path.display())),
    }
}

impl Store {
    fn new(identifier: &str, dev: bool) -> Result<Self, String> {
        let local = dirs::data_local_dir().ok_or("Cannot locate local data directory.")?;
        let state = local
            .join(identifier)
            .join(if dev { "settings-dev" } else { "settings" });
        #[cfg(windows)]
        let home = local;
        #[cfg(not(windows))]
        let home = dirs::home_dir().ok_or("Cannot locate home directory.")?;
        Ok(Self {
            dir: directory(dev)?,
            state,
            home,
        })
    }

    fn scheduled_profile(&self, id: &str) -> Result<Option<Profile>, String> {
        let _guard = self.lock()?;
        let catalog = self.current()?.ok_or(
            "Open rbackup to migrate the backup configuration before running scheduled backups.",
        )?;
        let index = catalog
            .profiles
            .profiles
            .iter()
            .position(|p| p.id == id)
            .ok_or("Scheduled profile is missing from profiles.json.")?;
        if !catalog.profiles.profiles[index].schedule.enabled {
            return Ok(None);
        }
        Ok(Some(catalog.join().swap_remove(index)))
    }

    fn lock(&self) -> Result<fs::File, String> {
        scheduler::private_directory(&self.dir)?;
        scheduler::private_directory(&self.state)?;
        // A schedule update can stop a runner while holding this lock.
        // Let a waiting runner respond to that cancellation.
        let file = crate::coordination::acquire(
            &self.state.join("config.lock"),
            true,
            &crate::restic::SIGNAL_CANCELLED,
        )?;
        self.recover()?;
        Ok(file)
    }

    fn current(&self) -> Result<Option<Catalog>, String> {
        match (
            read(&self.dir.join("profiles.json"))?,
            read(&self.dir.join("repositories.json"))?,
        ) {
            (Some(p), Some(r)) => Catalog::parse(p, r, &self.home).map(Some),
            (None, None)
                if !self
                    .state
                    .join("initialized")
                    .try_exists()
                    .map_err(|e| e.to_string())? =>
            {
                Ok(None)
            }
            _ => Err(format!(
                "Configuration is incomplete. Restore both profiles.json and repositories.json in {}.",
                self.dir.display()
            )),
        }
    }

    fn write_pair(&self, c: &Catalog) -> Result<(), String> {
        scheduler::write_json(&self.dir.join("repositories.json"), &c.repositories)?;
        scheduler::write_json(&self.dir.join("profiles.json"), &c.profiles)?;
        if self
            .current()?
            .ok_or("Missing configuration.")?
            .revision()?
            != c.revision()?
        {
            return Err("Could not verify saved configuration.".into());
        }
        Ok(())
    }

    // An interrupted edit rolls back both files. An interrupted first import finishes the pair.
    fn recover(&self) -> Result<(), String> {
        let pending = self.state.join("pending.json");
        if let Some(c) = read::<Catalog>(&pending)? {
            c.validate(&self.home)?;
            self.write_pair(&c)?;
            fs::remove_file(pending).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    fn commit(&self, next: &Catalog, previous: Option<&Catalog>) -> Result<(), String> {
        self.commit_with(next, previous, || Ok(()))
    }

    fn commit_with(
        &self,
        next: &Catalog,
        previous: Option<&Catalog>,
        apply: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        next.validate(&self.home)?;
        let pending = self.state.join("pending.json");
        if let Some(old) = previous {
            scheduler::write_json(&self.state.join("previous.json"), old)?;
        }
        scheduler::write_json(&pending, previous.unwrap_or(next))?;
        if let Err(error) = self.write_pair(next).and_then(|_| apply()) {
            self.recover()?;
            return Err(error);
        }
        fs::remove_file(pending).map_err(|e| e.to_string())
    }

    fn load(&self, legacy: Option<&[Profile]>) -> Result<Option<Catalog>, String> {
        let catalog = if let Some(saved) = self.current()? {
            saved
        } else if let Some(rows) = legacy {
            let mut first = Catalog {
                profiles: Profiles {
                    version: 1,
                    profiles: vec![],
                },
                repositories: Repositories {
                    version: 1,
                    repositories: vec![],
                },
            };
            first.reconcile(rows)?;
            self.commit(&first, None)?;
            first
        } else {
            return Ok(None);
        };
        let marker = self.state.join("initialized");
        if !marker.try_exists().map_err(|e| e.to_string())? {
            scheduler::write_json(&marker, &true)?;
        }
        Ok(Some(catalog))
    }

    fn save(
        &self,
        revision: &str,
        rows: &[Profile],
        removed: Option<&str>,
    ) -> Result<(String, Option<String>), String> {
        let mut current = self.current()?.ok_or("Missing configuration.")?;
        if current.revision()? != revision {
            return Err("Configuration changed on disk. Reload before saving.".into());
        }
        let previous = current.clone();
        current.reconcile(rows)?;
        let mut warning = None;
        if current.revision()? != revision {
            let old = previous.join();
            let changed: Vec<_> = rows
                .iter()
                .filter_map(|row| {
                    let original = old.iter().find(|p| p.id == row.id)?;
                    (row != original).then_some((original, row))
                })
                .collect();
            let deleted: Vec<_> = old
                .iter()
                .filter(|item| !rows.iter().any(|row| row.id == item.id))
                .collect();
            if deleted.len() > 1
                || deleted.first().map(|p| p.id.as_str()) != removed
                || changed.len() + deleted.len() > 1
            {
                return Err("Save one profile change at a time.".into());
            }
            // Renaming an offline repository must not revalidate or disable its timer.
            if let Some(&(original, row)) = changed.first()
                && !original.only_name_changed(row)
                && scheduler::installed_schedule(&row.id)?.is_some()
            {
                warning = scheduler::sync_with(row.clone(), |schedule, apply| {
                    let p = current
                        .profiles
                        .profiles
                        .iter_mut()
                        .find(|p| p.id == row.id)
                        .ok_or("Unknown profile.")?;
                    // Only propagate a disable. External edits own the configured timing.
                    p.schedule.enabled &= schedule.enabled;
                    self.commit_with(&current, Some(&previous), apply)
                })?;
            } else {
                self.commit_with(&current, Some(&previous), || {
                    if let Some(id) = removed {
                        scheduler::remove(id)?
                    }
                    Ok(())
                })?;
            }
        }
        Ok((current.revision()?, warning))
    }

    fn schedule(&self, revision: &str, id: &str, schedule: Schedule) -> Result<String, String> {
        let mut current = self.current()?.ok_or("Missing configuration.")?;
        if current.revision()? != revision {
            return Err("Configuration changed on disk. Reload before saving.".into());
        }
        let previous = current.clone();
        let profile = current
            .join()
            .into_iter()
            .find(|p| p.id == id)
            .ok_or("Unknown profile.")?;
        current
            .profiles
            .profiles
            .iter_mut()
            .find(|p| p.id == id)
            .ok_or("Unknown profile.")?
            .schedule = schedule.clone();
        self.commit_with(&current, Some(&previous), || {
            scheduler::save(profile, schedule)
        })?;
        current.revision()
    }

    fn settings(&self, values: Settings) -> Result<Settings, String> {
        let mut clean = Settings::new();
        for (key, value) in values {
            match key.as_str() {
                "restic-theme" | "restic-compact-sidebar" | "restic-active-profile" => {}
                _ if key.starts_with("restic-repository-id:") => {
                    let Ok((_, id)) = serde_json::from_str::<(String, String)>(&value) else {
                        continue;
                    };
                    if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
                        continue;
                    }
                }
                _ if key.starts_with("restic-pending-password:") => {
                    #[derive(Deserialize)]
                    #[serde(rename_all = "camelCase", deny_unknown_fields)]
                    struct Pending {
                        repository: String,
                        password_file: String,
                    }
                    let p: Pending = serde_json::from_str(&value)
                        .map_err(|_| "Invalid pending credential reference.")?;
                    if p.repository.is_empty()
                        || !password_file::is_managed_path(&self.home, Path::new(&p.password_file))
                    {
                        return Err("Invalid pending credential path.".into());
                    }
                }
                _ => continue,
            }
            clean.insert(key, value);
        }
        scheduler::write_json(&self.state.join("preferences.json"), &clean)?;
        Ok(clean)
    }
}

// The installed trigger may still exist after an external disable.
pub(crate) fn schedule_enabled(app: &tauri::AppHandle, id: &str) -> Result<bool, String> {
    let store = Store::new(&app.config().identifier, tauri::is_dev())?;
    let _guard = store.lock()?;
    Ok(store.current()?.is_some_and(|c| {
        c.profiles
            .profiles
            .iter()
            .any(|p| p.id == id && p.schedule.enabled)
    }))
}

pub(crate) fn scheduled_profile(id: &str, dev: bool) -> Result<Option<Profile>, String> {
    Store::new(&crate::context().config().identifier, dev)?.scheduled_profile(id)
}

#[tauri::command]
pub async fn load_configuration(
    app: tauri::AppHandle,
    legacy: Option<Vec<Profile>>,
    settings: Option<Settings>,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = Store::new(&app.config().identifier, tauri::is_dev())?;
        let _guard = store.lock()?;
        let catalog = store.load(legacy.as_deref())?;
        let preferences = match read::<Settings>(&store.state.join("preferences.json"))? {
            Some(values) => Some(values),
            None => settings.map(|values| store.settings(values)).transpose()?,
        };
        Ok(serde_json::json!({
            "profiles": catalog.as_ref().map(Catalog::join),
            "revision": catalog.as_ref().map(Catalog::revision).transpose()?,
            "settings": preferences,
            "migrateOnly": migration_only(),
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) fn migration_only() -> bool {
    std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "--migrate-config")
}

#[tauri::command]
pub async fn save_configuration(
    app: tauri::AppHandle,
    revision: String,
    profiles: Option<Vec<Profile>>,
    settings: Option<Settings>,
    removed: Option<String>,
    schedule: Option<(String, Schedule)>,
) -> Result<(String, Option<String>), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = Store::new(&app.config().identifier, tauri::is_dev())?;
        let _guard = store.lock()?;
        if let Some(values) = settings {
            store.settings(values)?;
        }
        if let Some(rows) = profiles {
            return store.save(&revision, &rows, removed.as_deref());
        }
        if let Some((id, schedule)) = schedule {
            return Ok((store.schedule(&revision, &id, schedule)?, None));
        }
        Ok((revision, None))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    #[test]
    fn scheduled_profile_reads_external_changes_and_respects_disable() {
        let root = std::env::temp_dir().join(format!("rb-schedule-{}", uuid::Uuid::new_v4()));
        let store = Store {
            dir: root.join("config"),
            state: root.join("state"),
            home: root.clone(),
        };
        assert!(store.scheduled_profile("home").is_err());
        let (mut p, mut r) = documents();
        let row = &mut p["profiles"][0];
        row["schedule"]["enabled"] = json!(true);
        row["sourceFiles"] = json!(["/new-source"]);
        row["excludeFiles"] = json!(["*.log"]);
        row["tags"] = json!(["changed"]);
        r["repositories"][0]["location"] = json!("/new-target");
        r["repositories"][0]["passwordFile"] = json!("/new-password");
        store
            .write_pair(&Catalog::parse(p, r, &root).unwrap())
            .unwrap();
        let profile = store.scheduled_profile("home").unwrap().unwrap();
        assert_eq!(profile.repository, "/new-target");
        assert_eq!(profile.sources, "/new-source");
        assert_eq!(profile.excludes, "*.log");
        assert_eq!(profile.tags, "changed");
        assert_eq!(profile.password_file, "/new-password");
        assert!(profile.maintenance.is_some());
        let (p, r) = documents();
        store
            .write_pair(&Catalog::parse(p, r, &root).unwrap())
            .unwrap();
        assert!(store.scheduled_profile("home").unwrap().is_none());
        fs::remove_file(store.dir.join("repositories.json")).unwrap();
        assert!(store.scheduled_profile("home").is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn migrates_once_and_recovers_interrupted_pair() {
        let root = std::env::temp_dir().join(format!("rb-config-{}", uuid::Uuid::new_v4()));
        let store = Store {
            dir: root.join("config"),
            state: root.join("state"),
            home: root.clone(),
        };
        let _guard = store.lock().unwrap();
        let (p, r) = documents();
        let source = Catalog::parse(p, r, &root).unwrap();
        let mut rows = source.join();
        for row in &mut rows {
            row.id = uuid::Uuid::new_v4().to_string();
        }
        let first = store.load(Some(&rows)).unwrap().unwrap();
        assert_eq!(first.join().len(), 2);
        let rev = first.revision().unwrap();
        let mut changed = rows.clone();
        changed[0].repository = "/other".into();
        changed[0].name = "Other".into();
        let next = store.save(&rev, &changed, None).unwrap().0;
        assert!(store.save(&rev, &rows, None).is_err());
        assert_eq!(
            store.load(Some(&rows)).unwrap().unwrap().join()[0].repository,
            "/other"
        );
        scheduler::write_json(&store.state.join("pending.json"), &first).unwrap();
        scheduler::write_json(&store.dir.join("profiles.json"), &first.profiles).unwrap();
        store.recover().unwrap();
        assert_eq!(store.load(None).unwrap().unwrap().revision().unwrap(), rev);
        assert_ne!(rev, next);
        let empty = Catalog::parse(
            json!({"version":1,"profiles":[]}),
            json!({"version":1,"repositories":[]}),
            &root,
        )
        .unwrap();
        assert!(
            store
                .commit_with(&empty, Some(&first), || Err(
                    "simulated scheduler failure".into()
                ))
                .is_err()
        );
        assert_eq!(store.current().unwrap().unwrap().revision().unwrap(), rev);
        store.commit(&empty, Some(&first)).unwrap();
        assert!(store.load(Some(&rows)).unwrap().unwrap().join().is_empty());
        fs::remove_file(store.dir.join("profiles.json")).unwrap();
        assert!(store.load(Some(&rows)).is_err());
        fs::remove_file(store.dir.join("repositories.json")).unwrap();
        assert!(store.load(Some(&rows)).is_err());
        drop(_guard);
        fs::remove_dir_all(root).unwrap();
    }

    fn documents() -> (Value, Value) {
        (
            serde_json::from_str(include_str!("../../tests/fixtures/config/profiles.json"))
                .unwrap(),
            serde_json::from_str(include_str!(
                "../../tests/fixtures/config/repositories.json"
            ))
            .unwrap(),
        )
    }

    #[test]
    fn round_trip_by_id_preserves_names_and_schedules() {
        let (p, mut r) = documents();
        r["repositories"].as_array_mut().unwrap().reverse();
        let mut catalog = Catalog::parse(p.clone(), r.clone(), Path::new("/home/example")).unwrap();
        let mut joined = catalog.join();
        assert_eq!(joined[0].repository, "/mnt/backups/restic");
        assert_eq!(
            joined[0].sources,
            "/home/example/Documents\n/home/example/Pictures"
        );
        catalog.update(&joined).unwrap();
        assert_eq!(json!(catalog.profiles), p);
        assert_eq!(json!(catalog.repositories), r);
        joined[0].repository = "/new".into();
        joined[0].name = "Renamed".into();
        catalog.update(&joined).unwrap();
        assert_eq!(catalog.repositories.repositories[1].location, "/new");
        assert_eq!(catalog.repositories.repositories[1].id, "nas");
        assert_eq!(catalog.profiles.profiles[0].name, "Renamed");
    }

    #[test]
    fn blank_and_empty_catalogs_round_trip() {
        let home = Path::new("/home/example");
        let empty = Catalog::parse(
            json!({"version":1,"profiles":[]}),
            json!({"version":1,"repositories":[]}),
            home,
        )
        .unwrap();
        assert!(empty.join().is_empty());
        let (mut p, mut r) = documents();
        for key in ["sourceFiles", "excludeFiles", "tags"] {
            p["profiles"][0][key] = json!([]);
        }
        r["repositories"][0]["location"] = json!("");
        r["repositories"][0]["passwordFile"] = json!("");
        let mut catalog = Catalog::parse(p.clone(), r.clone(), home).unwrap();
        catalog.update(&catalog.join()).unwrap();
        assert_eq!(json!(catalog.profiles), p);
        assert_eq!(json!(catalog.repositories), r);
    }

    #[test]
    fn invalid_documents_fail_closed() {
        for (key, value) in [
            ("/version", json!(2)),
            ("/profiles/1/id", json!("home")),
            ("/profiles/0/repositoryIds", json!([])),
            ("/profiles/0/repositoryIds", json!(["remote"])),
            ("/profiles/0/repositoryIds", json!(["missing"])),
            ("/profiles/0/repositoryIds", json!(["nas", "remote"])),
            ("/profiles/0/sourceFiles", json!(["a\nb"])),
            ("/profiles/1/schedule/time", json!("25:00")),
        ] {
            let (mut p, r) = documents();
            *p.pointer_mut(key).unwrap() = value;
            assert!(
                Catalog::parse(p, r, Path::new("/home/example")).is_err(),
                "{key}"
            );
        }
        for (key, value) in [
            ("password", json!("")),
            ("id", json!("remote")),
            ("noPassword", json!(true)),
            ("managedPassword", json!(true)),
            (
                "maintenance",
                json!({"keepLast":10001,"keepDaily":0,"keepWeekly":0,"keepMonthly":0,"readData":false}),
            ),
        ] {
            let (p, mut r) = documents();
            r["repositories"][0][key] = value;
            assert!(
                Catalog::parse(p, r, Path::new("/home/example")).is_err(),
                "{key}"
            );
        }
    }
}
