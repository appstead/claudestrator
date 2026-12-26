# The Claudestrator icon (vscode/media/icon.svg) in 3D, for the social preview and the README banner: its dark tile
# with bevelled edges, the three agents standing on it and their conductor a glowing sphere, lit from the top left, on a
# transparent background with its shadow. Renders logo.png beside this file:
#   /Applications/Blender.app/Contents/MacOS/Blender -b -P .github/art/logo.py
import math
import os

import bmesh
import bpy
from mathutils import Vector

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, 'logo.png')

# The mark as icon.svg draws it, in its own units (1024 across, y down): three arcs of a ring, a circle in its gap.
RING, RING_RADIUS, STROKE_WIDTH = (499, 512), 234, 116
# Each arc from its first angle to its last, in degrees (clockwise from the right), its round ends not counted.
CAP = math.degrees(STROKE_WIDTH / 2 / RING_RADIUS)
AGENTS = [(49 + i * 91 + CAP, 129 + i * 91 - CAP) for i in range(3)]
CONDUCTOR = ((733, 512), 86)
TILE_MIN, TILE_SIZE, TILE_RADIUS = 100, 824, 185
# What the SVG does not have, in Blender's units: the tile is 29 of them across.
SCALE = 29 / TILE_SIZE
TILE_DEPTH = 2.6
AGENT_HEIGHT = 1.7


def to_world(p):
    """A point of the SVG (y down) on the tile's plane, centred on the tile."""
    return ((p[0] - 512) * SCALE, (512 - p[1]) * SCALE)


def srgb(hex_colour):
    """A colour as written in the SVG, in Blender's linear space."""
    def lin(c):
        c /= 255
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
    return tuple(lin(int(hex_colour[i:i + 2], 16)) for i in (1, 3, 5)) + (1.0,)


def arc_outline(first, last, steps=64, cap_steps=20):
    """An arc of the ring as an outline: its outer edge, a round end, its inner edge, the other end."""
    def at(centre, r, degrees):
        a = math.radians(degrees)
        return (centre[0] + r * math.cos(a), centre[1] + r * math.sin(a))
    half = STROKE_WIDTH / 2
    turn = [first + (last - first) * i / steps for i in range(steps + 1)]
    cap = [180 * i / cap_steps for i in range(1, cap_steps)]
    return [
        *(at(RING, RING_RADIUS + half, a) for a in turn),
        *(at(at(RING, RING_RADIUS, last), half, last + a) for a in cap),
        *(at(RING, RING_RADIUS - half, a) for a in reversed(turn)),
        *(at(at(RING, RING_RADIUS, first), half, first + 180 + a) for a in cap),
    ]


def rounded_square(x0, y0, size, r, steps=24):
    pts = []
    corners = ((x0 + size - r, y0 + r, -math.pi / 2), (x0 + size - r, y0 + size - r, 0), (x0 + r, y0 + size - r, math.pi / 2), (x0 + r, y0 + r, math.pi))
    for cx, cy, start in corners:
        for i in range(steps + 1):
            a = start + (math.pi / 2) * i / steps
            pts.append((cx + r * math.cos(a), cy + r * math.sin(a)))
    return pts


def prism(name, outlines, z0, depth, material, bevel=None):
    """Outlines (SVG units) made solid from z0 up by depth; its edges bevelled when `bevel` is given."""
    bm = bmesh.new()
    for outline in outlines:
        verts = [bm.verts.new((*to_world(p), z0)) for p in outline]
        face = bm.faces.new(verts)
        if face.normal.z < 0:
            face.normal_flip()
        ext = bmesh.ops.extrude_face_region(bm, geom=[face])
        moved = [v for v in ext['geom'] if isinstance(v, bmesh.types.BMVert)]
        bmesh.ops.translate(bm, verts=moved, vec=Vector((0, 0, depth)))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    obj.data.materials.append(material)
    if bevel is not None:
        finish(obj, bevel)
    return obj


def finish(obj, bevel):
    """Bevelled edges, smooth where they round and sharp where they meet."""
    mod = obj.modifiers.new('bevel', 'BEVEL')
    mod.width = bevel
    mod.segments = 8
    mod.limit_method = 'ANGLE'
    mod.angle_limit = math.radians(40)
    mod.harden_normals = True
    obj.modifiers.new('normals', 'WEIGHTED_NORMAL')
    for poly in obj.data.polygons:
        poly.use_smooth = True


def material(name, colour, roughness, coat, glow=0.0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    bsdf = m.node_tree.nodes['Principled BSDF']
    bsdf.inputs['Base Color'].default_value = srgb(colour)
    bsdf.inputs['Roughness'].default_value = roughness
    bsdf.inputs['Coat Weight'].default_value = coat
    bsdf.inputs['Emission Color'].default_value = srgb(colour)
    bsdf.inputs['Emission Strength'].default_value = glow
    return m


def area_light(name, location, energy, size, colour=(1, 1, 1)):
    data = bpy.data.lights.new(name, 'AREA')
    data.energy = energy
    data.size = size
    data.color = colour
    obj = bpy.data.objects.new(name, data)
    bpy.context.collection.objects.link(obj)
    obj.location = location
    direction = Vector((0, 0, TILE_DEPTH)) - obj.location
    obj.rotation_euler = direction.to_track_quat('-Z', 'Y').to_euler()
    return obj


def main():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene

    prism('tile', [rounded_square(TILE_MIN, TILE_MIN, TILE_SIZE, TILE_RADIUS)], 0, TILE_DEPTH, material('tile', '#2F293C', 0.5, 0.0), 0.6)
    cream = material('cream', '#FAF6EE', 0.42, 0.2, 0.08)
    for i, (first, last) in enumerate(AGENTS):
        prism(f'agent-{i}', [arc_outline(first, last)], TILE_DEPTH - 0.05, AGENT_HEIGHT + 0.05, cream, 0.6)
    centre, radius = CONDUCTOR
    at = (*to_world(centre), TILE_DEPTH + 1.4)
    bpy.ops.mesh.primitive_uv_sphere_add(segments=128, ring_count=64, radius=radius * SCALE, location=at)
    bpy.ops.object.shade_smooth()
    bpy.context.active_object.data.materials.append(material('conductor', '#E0673D', 0.28, 0.6, 0.25))
    glow = bpy.data.objects.new('glow', bpy.data.lights.new('glow', 'POINT'))
    glow.data.energy, glow.data.color, glow.data.shadow_soft_size = 2600, (1, 0.38, 0.18), 2
    glow.location = (at[0], at[1], at[2] + 5)
    bpy.context.collection.objects.link(glow)

    # The icon stands upright, square to the viewer: only a slight lean back shows its depth.
    pivot = bpy.data.objects.new('pivot', None)
    bpy.context.collection.objects.link(pivot)
    for obj in list(bpy.context.collection.objects):
        if obj is not pivot and (obj.type == 'MESH' or obj.name == 'glow'):
            obj.parent = pivot
    pivot.rotation_euler = (math.radians(10), 0, 0)
    pivot.location = (0, 0, 4)

    # The floor only takes its shadow: the background stays transparent.
    bpy.ops.mesh.primitive_plane_add(size=200, location=(0, 0, -2))
    bpy.context.active_object.is_shadow_catcher = True

    cam_data = bpy.data.cameras.new('camera')
    cam_data.lens = 85
    cam = bpy.data.objects.new('camera', cam_data)
    bpy.context.collection.objects.link(cam)
    cam.location = (0, -4, 118)
    cam.rotation_euler = (math.radians(2), 0, 0)
    scene.camera = cam

    area_light('key', (-35, 35, 70), 60000, 40, (1.0, 0.97, 0.93))
    area_light('fill', (45, -25, 50), 18000, 50, (0.93, 0.95, 1.0))
    area_light('rim', (10, 70, 25), 20000, 25, (1.0, 0.92, 0.86))

    world = bpy.data.worlds.new('world')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs['Color'].default_value = (0.05, 0.045, 0.06, 1)
    world.node_tree.nodes['Background'].inputs['Strength'].default_value = 1.2
    scene.world = world

    scene.render.engine = 'CYCLES'
    scene.cycles.samples = 160
    scene.cycles.use_denoising = True
    try:
        prefs = bpy.context.preferences.addons['cycles'].preferences
        prefs.compute_device_type = 'METAL'
        prefs.get_devices()
        for d in prefs.devices:
            d.use = True
        scene.cycles.device = 'GPU'
    except Exception:
        scene.cycles.device = 'CPU'
    scene.render.film_transparent = True
    scene.render.resolution_x = 1100
    scene.render.resolution_y = 1100
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_mode = 'RGBA'
    # Standard, not AgX: the brand's colours as they are, not tone-mapped away.
    scene.view_settings.view_transform = 'Standard'
    scene.render.filepath = OUT
    bpy.ops.render.render(write_still=True)


main()
