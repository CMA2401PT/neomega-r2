import { r2linkSource } from "neomega-r2-link";
import { start } from "../../r2-frontend/dist/player.js";
import { defaultResources, loadDefaultRecipe } from "./embedded-materials.mjs";

const dialog = document.querySelector("#connection");
const address = document.querySelector("#ws");
const status = document.querySelector("#connection-status");
const switchSource = document.querySelector("#switch-source");
const back = document.querySelector("#back");

function socketURL(value) {
  if (!/^wss?:\/\//i.test(value) || value.includes("#")) {
    throw Error("请输入有效的 ws:// 或 wss:// 地址");
  }
  return new URL(value).href;
}

dialog.querySelector("form").onsubmit = event => {
  event.preventDefault();
  try {
    // 每个地址使用独立的页面会话，切换时一并释放旧连接、Worker 和 GPU 设备。
    const page = new URL(location.href);
    page.searchParams.set("ws", socketURL(address.value.trim()));
    if (page.href === location.href) location.reload();
    else location.assign(page.href);
  } catch (error) {
    status.textContent = error.message;
    address.focus();
  }
};
switchSource.onclick = () => dialog.showModal();
back.onclick = () => dialog.close();
dialog.oncancel = event => { if (back.hidden) event.preventDefault(); };

async function connect() {
  address.value = new URL(location.href).searchParams.get("ws") ?? address.value;
  dialog.showModal();
  status.textContent = "正在连接…";
  let source, player, scene, latestCamera;
  try {
    source = r2linkSource(socketURL(address.value), {
      onCamera(camera) {
        latestCamera = camera;
        player?.moveCamera(camera);
      },
      onScene(update) {
        scene.name = update.name;
      },
      onState(state, reason) {
        if (state === "connected") {
          status.textContent = "已连接";
          switchSource.textContent = "切换连接";
        } else if (state === "reconnecting") {
          status.textContent = reason + "，正在重连…";
          switchSource.textContent = "正在重连 · 切换连接";
        }
      },
    });
    const welcome = await source.welcome;
    scene = {
      source, name: welcome.scene.name, camera: welcome.camera, chunks: () => source.chunks(),
      actions: switchSource, readResource: defaultResources(), loadRecipe: loadDefaultRecipe,
    };
    status.textContent = "已连接，正在启动渲染器…";
    player = await start(scene);
    if (latestCamera) player.moveCamera(latestCamera);
    back.hidden = switchSource.hidden = false;
    if (source.state === "connected") status.textContent = "已连接";
    dialog.close();
  } catch (error) {
    source?.close();
    status.textContent = error.message;
  }
}
void connect();
