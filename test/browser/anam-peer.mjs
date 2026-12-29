// The far end of a call: a page that answers the Anam SDK's WebRTC offer.
// Message names and fields are those of @anam-ai/js-sdk 4.31.0.
export const PEER_PAGE = `<!doctype html><meta charset="utf-8"><body><script type="module">
const canvas = document.createElement("canvas");
[canvas.width, canvas.height] = [320, 480];
const pen = canvas.getContext("2d");
let step = 0;
setInterval(() => {
  pen.fillStyle = "hsl(" + (step++ * 7) % 360 + " 80% 50%)";
  pen.fillRect(0, 0, 320, 480);
}, 40);
const peers = new Map();

window.answer = async (sessionId, offer) => {
  const peer = new RTCPeerConnection();
  const channel = peer.createDataChannel("session", { ordered: true, negotiated: true, id: 0 });
  channel.onmessage = ({ data }) => window.fromCall(sessionId, JSON.parse(data).message_type);
  peers.set(sessionId, { peer, channel });
  await peer.setRemoteDescription(offer);
  const tone = new AudioContext(), out = tone.createMediaStreamDestination(), source = tone.createOscillator();
  source.connect(out);
  source.start();
  // One stream, because browsers never refuse to start a video without sound.
  const stream = new MediaStream();
  peer.addTrack(canvas.captureStream(25).getVideoTracks()[0], stream);
  peer.addTrack(out.stream.getAudioTracks()[0], stream);
  await peer.setLocalDescription(await peer.createAnswer());
  if (peer.iceGatheringState !== "complete") {
    await new Promise((resolve) => { peer.onicegatheringstatechange = () => peer.iceGatheringState === "complete" && resolve(); });
  }
  return { type: "answer", sdp: peer.localDescription.sdp, negotiatedSessionDataChannelId: 0 };
};
window.candidate = (sessionId, candidate) => peers.get(sessionId)?.peer.addIceCandidate(candidate);
window.tell = async (sessionId, messageType, data) => {
  const { channel } = peers.get(sessionId);
  if (channel.readyState !== "open") await new Promise((resolve) => channel.addEventListener("open", resolve, { once: true }));
  channel.send(JSON.stringify({ messageType, data }));
};
window.recordLoop = async () => {
  const recorder = new MediaRecorder(canvas.captureStream(25), { mimeType: "video/webm" });
  const parts = [];
  recorder.ondataavailable = ({ data }) => parts.push(data);
  recorder.start();
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await new Promise((resolve) => { recorder.onstop = resolve; recorder.stop(); });
  return [...new Uint8Array(await new Blob(parts).arrayBuffer())];
};
</script>`;
