#!/usr/bin/env node
// Docker CLI for tests: runs the commands of the disk usage daemon on the containers of a JSON file
import fs from "fs";
import path from "path";
import console from "console";
import process from "process";

const dir = import.meta.dirname;
const statePath = path.join(dir, "containers.json");
const containers = JSON.parse(fs.readFileSync(statePath, "utf8"));
const [command, ...args] = process.argv.slice(2);
fs.appendFileSync(path.join(dir, "calls.txt"), `${command} ${args.join(" ")}\n`);

// The containers that are still recorded when they are started
const recorded = Object.keys(
  JSON.parse(process.env.TEST_RECORD_PATH ? fs.readFileSync(process.env.TEST_RECORD_PATH, "utf8") : "{}")[
    "disk-usage-stopped-containers"
  ] ?? {}
);
function start(name) {
  if (recorded.includes(name)) fs.appendFileSync(path.join(dir, "calls.txt"), `started while recorded: ${name}\n`);
  containers[name].state = "running";
  containers[name].startedAt = new Date().toISOString();
}

const names = args.filter((arg) => arg in containers);
function requireNames() {
  if (names.length > 0) return;
  console.error(`docker ${command} requires at least 1 argument`);
  process.exit(1);
}

if (command === "ps") {
  const filters = args.filter((arg) => arg.startsWith("name=")).map((arg) => arg.slice("name=".length));
  for (const [name, { state }] of Object.entries(containers))
    if (filters.some((filter) => name.includes(filter)) && (args.includes("--all") || state === "running"))
      console.log(name);
} else if (command === "inspect") {
  requireNames();
  for (const name of names) {
    const { state, startedAt, dnpName, service } = containers[name];
    console.log(`/${name} ${state} ${startedAt} unless-stopped ${service ?? dnpName} ${dnpName}`);
  }
} else if (command === "stop") {
  requireNames();
  for (const name of names) {
    if (containers[name].cannotStop) {
      console.error(`cannot stop container: ${name}`);
      process.exitCode = 1;
    } else {
      containers[name].state = "exited";
      console.log(name);
    }
  }
} else if (command === "start") {
  requireNames();
  for (const name of names) {
    const { needs, cannotStart } = containers[name];
    if (cannotStart || (needs && containers[needs].state !== "running")) {
      console.error(`cannot start container: ${name}`);
      process.exitCode = 1;
    } else {
      start(name);
      console.log(name);
    }
  }
} else if (command === "compose") {
  // docker compose -f <dir of the package>/docker-compose.yml start [SERVICE...]
  const dnpName = path.basename(path.dirname(args[1]));
  const byService = (service) =>
    Object.keys(containers).find(
      (name) => containers[name].dnpName === dnpName && containers[name].service === service
    );
  const startWithDependencies = (service) => {
    const { dependsOn = [], runsOnce } = containers[byService(service)];
    dependsOn.forEach(startWithDependencies);
    start(byService(service));
    if (runsOnce) containers[byService(service)].state = "exited";
  };
  if (args[2] === "start") args.slice(3).forEach(startWithDependencies);
}
fs.writeFileSync(statePath, JSON.stringify(containers));
